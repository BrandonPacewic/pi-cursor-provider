/**
 * Pi Cursor Provider Extension
 *
 * Routes Pi model requests through the Cursor Agent CLI (`agent`) so that any
 * active Cursor subscription can be used from inside Pi.
 *
 * Authentication is handled by the CLI itself — run `agent login` (or set the
 * CURSOR_API_KEY environment variable) before using this provider.
 *
 * Usage:
 *   pi install npm:@jiah-liu/pi-cursor-provider
 *   # Then /model cursor/<model-id>, e.g. /model cursor/claude-opus-4-8
 *
 * Configuration env vars:
 *   CURSOR_AGENT_PATH   Path to the Cursor Agent CLI binary (default: "agent")
 *   CURSOR_API_KEY      API key for Cursor (used by the agent subprocess if set)
 *   CURSOR_AGENT_FORCE  Set to "1" to allow --force (writes in print mode)
 *   CURSOR_AGENT_TRUST       Set to "1" to allow --trust and --approve-mcps
 *   CURSOR_AGENT_TIMEOUT_MS  Request timeout in ms (default: 600000)
 *   CURSOR_AGENT_DISCOVERY_TIMEOUT_MS  `agent models` timeout in ms (default: 15000)
 *   CURSOR_PI_SYSTEM_PROMPT  Pi system prompt sent to Cursor: filtered (default), full or off
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  ImageContent,
  Model,
  SimpleStreamOptions,
  TextContent,
  ThinkingContent,
  ToolCall,
  UserMessage,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { CursorRun, type RunItem, terminate } from "./cursor-run.ts";
import { piDiff, registerCursorToolRows } from "./cursor-tool-rows.ts";
import { isCursorToolName, offersTools, toolResults } from "./cursor-tools.ts";
import {
  type CursorModelDef,
  ModelCatalog,
  parseAgentModelsOutput,
  STATIC_MODELS,
} from "./models.ts";
import { cursorSystemPrompt } from "./system-prompt.ts";

// ---------------------------------------------------------------------------
// Models live in ./models.ts
// ---------------------------------------------------------------------------

/** Literal apiKey so Pi 0.77+ shows models without CURSOR_API_KEY. Never sent on the wire. */
const CURSOR_CLI_PLACEHOLDER_API_KEY = "cursor-cli";

/** The model catalog of the running extension; replaced when the extension loads. */
let catalog = new ModelCatalog(STATIC_MODELS);

// ---------------------------------------------------------------------------
// Dynamic model discovery via `agent models`
// ---------------------------------------------------------------------------

const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_PROMPT_CHARS = 4_000_000;
/** How much of a Cursor tool's output is sent back when a whole transcript is replayed. */
const REPLAYED_CURSOR_RESULT_CHARS = 2_000;

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 1_000 ? value : fallback;
}

function discoveryTimeoutMs(): number {
  return positiveEnv(
    "CURSOR_AGENT_DISCOVERY_TIMEOUT_MS",
    DEFAULT_DISCOVERY_TIMEOUT_MS,
  );
}

function requestTimeoutMs(): number {
  return positiveEnv("CURSOR_AGENT_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
}

function maxPromptChars(): number {
  return positiveEnv("CURSOR_AGENT_MAX_PROMPT_CHARS", DEFAULT_MAX_PROMPT_CHARS);
}

function runAgentModels(agentPath: string): Promise<CursorModelDef[]> {
  return new Promise((resolve, reject) => {
    const args = ["models"];

    let stdout = "";
    let stderr = "";
    const child = spawn(agentPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    const timeout = setTimeout(() => {
      terminate(child);
      reject(
        new Error(`agent models timed out after ${discoveryTimeoutMs()}ms`),
      );
    }, discoveryTimeoutMs());

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(
          new Error(`agent models exited with code ${code}: ${stderr.trim()}`),
        );
        return;
      }
      const models = parseAgentModelsOutput(stdout);
      if (models.length === 0) {
        reject(new Error("agent models returned no models"));
        return;
      }
      resolve(models);
    });
  });
}

// ---------------------------------------------------------------------------
// Prompt serialisation
// Prompt is delivered on stdin (not argv): a single Linux argv cannot exceed
// MAX_ARG_STRLEN (131072), and long Pi sessions hit that during compaction.
// Images are written to temp files; the CLI reads them via those paths.
// ---------------------------------------------------------------------------

const MIME_TYPE_TO_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
};

interface PromptTempFiles {
  dir: string | null;
  imageCount: number;
}

interface ImageBlock {
  type: "image";
  mimeType: string;
  data?: string;
  path?: string;
}

function stripDataUrlPrefix(data: string): string {
  return data.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
}

function getImageExtension(mimeType: string): string {
  return MIME_TYPE_TO_EXTENSION[mimeType] ?? "bin";
}

async function ensurePromptTempDir(state: PromptTempFiles): Promise<string> {
  if (state.dir) return state.dir;
  state.dir = await mkdtemp(join(tmpdir(), "pi-cursor-provider-"));
  return state.dir;
}

async function cleanupPromptTempFiles(state: PromptTempFiles): Promise<void> {
  if (!state.dir) return;
  const dir = state.dir;
  state.dir = null;
  await rm(dir, { recursive: true, force: true });
}

async function imageBlockToPromptText(
  block: ImageBlock,
  state: PromptTempFiles,
): Promise<string> {
  if (block.path) return block.path;
  const data = block.data;
  if (!data) {
    return `[Image: ${block.mimeType} — no image data was provided]`;
  }
  const dir = await ensurePromptTempDir(state);
  state.imageCount += 1;
  const path = join(
    dir,
    `image-${state.imageCount}.${getImageExtension(block.mimeType)}`,
  );
  const image = Buffer.from(stripDataUrlPrefix(data), "base64");
  if (image.length > maxPromptChars()) {
    throw new Error(`Image exceeds the ${maxPromptChars()} byte prompt limit`);
  }
  await writeFile(path, image);
  return path;
}

async function contentBlockToText(
  block: TextContent | ImageContent,
  state: PromptTempFiles,
): Promise<string> {
  if (block.type === "text") return block.text;
  return imageBlockToPromptText(block as ImageBlock, state);
}

async function serializeContentBlocks(
  blocks: (TextContent | ImageContent)[],
  state: PromptTempFiles,
): Promise<string> {
  const parts: string[] = [];
  for (const block of blocks) {
    parts.push(await contentBlockToText(block, state));
  }
  return parts.join("\n");
}

async function serializeContext(
  context: Context,
  state: PromptTempFiles,
): Promise<string> {
  const lines: string[] = [];

  const systemPrompt = cursorSystemPrompt(context);
  if (systemPrompt) lines.push(`[System]\n${systemPrompt}\n`);
  lines.push(...(await serializeMessages(context.messages, state)));
  return withinPromptLimit(lines.join("\n\n"));
}

function withinPromptLimit(prompt: string): string {
  if (prompt.length > maxPromptChars()) {
    throw new Error(`Prompt exceeds the ${maxPromptChars()} character limit`);
  }
  return prompt;
}

async function serializeMessages(
  messages: Context["messages"],
  state: PromptTempFiles,
): Promise<string[]> {
  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : await serializeContentBlocks(msg.content, state);
      lines.push(`[User]\n${text}`);
    } else if (msg.role === "assistant") {
      const parts: string[] = [];
      for (const block of msg.content) {
        if (block.type === "text") parts.push(block.text);
        else if (block.type === "toolCall") {
          parts.push(
            `[Tool call: ${block.name} ${JSON.stringify(block.arguments)}]`,
          );
        }
      }
      const text = parts.join("\n");
      if (text.trim()) {
        lines.push(`[Assistant]\n${text}`);
      }
    } else if (msg.role === "toolResult") {
      let text = await serializeContentBlocks(msg.content, state);
      // Cursor ran these itself and summarised them in its answer; a replay needs the gist only.
      if (
        isCursorToolName(msg.toolName) &&
        text.length > REPLAYED_CURSOR_RESULT_CHARS
      ) {
        text = `${text.slice(0, REPLAYED_CURSOR_RESULT_CHARS)}\n[output cut]`;
      }
      if (text.trim()) {
        lines.push(`[Tool result: ${msg.toolName}]\n${text}`);
      }
    }
  }

  return lines;
}

async function serializeUserMessages(
  messages: UserMessage[],
  state: PromptTempFiles,
): Promise<string> {
  const parts: string[] = [];
  for (const { content } of messages) {
    parts.push(
      typeof content === "string"
        ? content
        : await serializeContentBlocks(content, state),
    );
  }
  return withinPromptLimit(parts.join("\n\n"));
}

function isUserMessage(message: Context["messages"][number]): boolean {
  return message.role === "user";
}

/** Whether a message is a step of a run, with the rest of the run still to come. */
function isUnfinishedRound(message: AssistantMessage): boolean {
  return (
    message.stopReason === "toolUse" &&
    message.content.at(-1)?.type === "toolCall"
  );
}

/**
 * What a resumed Cursor chat has not seen: everything after the last run that ended. That is the
 * new user messages, of which Pi can deliver several at once, and, when Pi retries a run that
 * failed part way, the steps it had already taken.
 */
async function serializeUnseen(
  context: Context,
  state: PromptTempFiles,
): Promise<string> {
  const lastEnded = context.messages.findLastIndex(
    (msg) => msg.role === "assistant" && !isUnfinishedRound(msg),
  );
  const after = context.messages.slice(lastEnded + 1);
  const firstNew = after.findIndex((msg) => msg.role !== "toolResult");
  const unseen = (firstNew === -1 ? [] : after.slice(firstNew)).filter(
    (msg) => msg.role !== "system",
  );
  if (unseen.length === 0) return serializeContext(context, state);
  if (unseen.every(isUserMessage)) {
    return serializeUserMessages(unseen as UserMessage[], state);
  }
  return withinPromptLimit(
    (await serializeMessages(unseen, state)).join("\n\n"),
  );
}

/** The user messages at the end of the context, after everything the assistant and its tools said. */
function trailingUserMessages(context: Context): UserMessage[] {
  const lastOther = context.messages.findLastIndex(
    (msg) => msg.role === "assistant" || msg.role === "toolResult",
  );
  return context.messages
    .slice(lastOther + 1)
    .filter(isUserMessage) as UserMessage[];
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

interface CursorSessionState {
  chatId?: string;
  workspace?: string;
  dirty: boolean;
  /** The run Pi is part way through, between two of its messages. */
  run?: CursorRun;
  /** Messages that reached Pi's transcript during the run, to send to Cursor after it. */
  late: UserMessage[];
}

function newCursorSession(): CursorSessionState {
  return { dirty: false, late: [] };
}

function clearCursorSession(session: CursorSessionState): void {
  session.chatId = undefined;
  session.workspace = undefined;
  session.dirty = true;
  if (session.run) session.run.keepsChat = false;
}

// ---------------------------------------------------------------------------
// The assistant message Pi is shown
// ---------------------------------------------------------------------------

type TimedMessage = AssistantMessage & { duration?: number; ttft?: number };

/** Builds one assistant message from run items and reports each change to Pi. */
class MessageWriter {
  readonly output: TimedMessage;
  private readonly startTime = Date.now();
  private firstTokenTime: number | undefined;
  private openBlock: TextContent | ThinkingContent | undefined;

  constructor(
    private readonly stream: AssistantMessageEventStream,
    model: Model<Api>,
    modelId: string,
  ) {
    this.output = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: modelId,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: this.output });
  }

  write(item: RunItem): void {
    switch (item.type) {
      case "text":
        this.appendText(item.delta);
        break;
      case "thinking":
        this.appendThinking(item.delta);
        break;
      case "toolCall":
        this.addToolCall(item.id, item.call.name, item.call.args);
        break;
      default:
        this.closeBlock();
    }
  }

  /** Forget what was written, for a run that is started again. */
  reset(): void {
    this.closeBlock();
    this.output.content = [];
  }

  done(reason: "stop" | "toolUse"): void {
    this.closeBlock();
    this.output.stopReason = reason;
    this.setTiming();
    this.stream.push({ type: "done", reason, message: this.output });
    this.stream.end();
  }

  fail(reason: "aborted" | "error", message?: string): void {
    this.closeBlock();
    this.output.stopReason = reason;
    if (message !== undefined) this.output.errorMessage = message;
    this.setTiming();
    this.stream.push({ type: "error", reason, error: this.output });
    this.stream.end();
  }

  private get lastIndex(): number {
    return this.output.content.length - 1;
  }

  private setTiming(): void {
    this.output.duration = Date.now() - this.startTime;
    this.output.ttft =
      this.firstTokenTime === undefined
        ? undefined
        : this.firstTokenTime - this.startTime;
  }

  private closeBlock(): void {
    const block = this.openBlock;
    if (!block) return;
    this.openBlock = undefined;
    const at = { contentIndex: this.lastIndex, partial: this.output };
    if (block.type === "text") {
      this.stream.push({ type: "text_end", content: block.text, ...at });
    } else {
      this.stream.push({
        type: "thinking_end",
        content: block.thinking,
        ...at,
      });
    }
  }

  private appendText(delta: string): void {
    this.firstTokenTime ??= Date.now();
    let block = this.openBlock;
    if (block?.type !== "text") {
      this.closeBlock();
      block = { type: "text", text: "" };
      this.openBlock = block;
      this.output.content.push(block);
      this.stream.push({
        type: "text_start",
        contentIndex: this.lastIndex,
        partial: this.output,
      });
    }
    block.text += delta;
    this.stream.push({
      type: "text_delta",
      contentIndex: this.lastIndex,
      delta,
      partial: this.output,
    });
  }

  private appendThinking(delta: string): void {
    this.firstTokenTime ??= Date.now();
    let block = this.openBlock;
    if (block?.type !== "thinking") {
      this.closeBlock();
      block = { type: "thinking", thinking: "" };
      this.openBlock = block;
      this.output.content.push(block);
      this.stream.push({
        type: "thinking_start",
        contentIndex: this.lastIndex,
        partial: this.output,
      });
    }
    block.thinking += delta;
    this.stream.push({
      type: "thinking_delta",
      contentIndex: this.lastIndex,
      delta,
      partial: this.output,
    });
  }

  /** A Pi tool call block for a Cursor tool call, so Pi draws it as a tool row. */
  private addToolCall(
    id: string,
    name: string,
    args: Record<string, unknown>,
  ): void {
    this.firstTokenTime ??= Date.now();
    this.closeBlock();
    const block: ToolCall = { type: "toolCall", id, name, arguments: {} };
    this.output.content.push(block);
    const at = { contentIndex: this.lastIndex, partial: this.output };
    this.stream.push({ type: "toolcall_start", ...at });
    block.arguments = args as ToolCall["arguments"];
    this.stream.push({
      type: "toolcall_delta",
      delta: JSON.stringify(args),
      ...at,
    });
    this.stream.push({ type: "toolcall_end", toolCall: block, ...at });
  }
}

// ---------------------------------------------------------------------------
// streamSimple: the custom backend for the cursor provider
// ---------------------------------------------------------------------------

/** Start Cursor on what its chat has not seen, or on `messages` when they are given. */
async function startRun(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions | undefined,
  session: CursorSessionState,
  messages?: UserMessage[],
): Promise<CursorRun> {
  // A request that offers no tools is a one-off, such as the summary Pi asks for
  // when it compacts or switches branches. It carries all the text it works on
  // in one message, so it runs in a chat of its own. Resumed, that text would be
  // piled onto the conversation's chat (past the point where Haiku's price
  // steps up, for one) and the summary's question and answer would stay in it.
  const oneShot = !offersTools(context);
  const chatId = oneShot ? undefined : session.chatId;
  const reasoningLevel = (options as { reasoning?: string })?.reasoning;
  const promptTempFiles: PromptTempFiles = { dir: null, imageCount: 0 };
  try {
    let prompt: string;
    if (!chatId) prompt = await serializeContext(context, promptTempFiles);
    else if (messages) {
      prompt = await serializeUserMessages(messages, promptTempFiles);
    } else prompt = await serializeUnseen(context, promptTempFiles);

    const args = [
      "--print",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--model",
      catalog.toCursorId(model.id, reasoningLevel),
      "--workspace",
      process.cwd(),
    ];
    if (chatId) args.push("--resume", chatId);
    if (process.env.CURSOR_AGENT_TRUST === "1") {
      args.push("--trust", "--approve-mcps");
    }
    if (process.env.CURSOR_AGENT_FORCE === "1") {
      args.push("--force");
    }

    return new CursorRun({
      agentPath:
        process.env.CURSOR_AGENT_PATH ?? process.env.AGENT_PATH ?? "agent",
      args,
      // Delivered on stdin (not argv): a single Linux argv cannot exceed
      // MAX_ARG_STRLEN (131072), and long Pi sessions hit that during compaction.
      prompt,
      modelId: model.id,
      resumedChatId: chatId,
      timeoutMs: requestTimeoutMs(),
      signal: options?.signal,
      showTools: !oneShot,
      results: toolResults,
      diff: piDiff,
      onClose: () => void cleanupPromptTempFiles(promptTempFiles),
    });
  } catch (error) {
    await cleanupPromptTempFiles(promptTempFiles);
    throw error;
  }
}

/** Write the run's next message to `stream`: up to the end of a round, or to the end of the run. */
async function streamNextMessage(
  stream: AssistantMessageEventStream,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions | undefined,
  session: CursorSessionState,
): Promise<void> {
  const oneShot = !offersTools(context);
  let run = oneShot ? undefined : session.run;
  if (!oneShot) session.run = undefined;
  // A new request after an abort is a new prompt, not the rest of the aborted run.
  if (run?.stopped && !options?.signal?.aborted) run = undefined;

  const writer = new MessageWriter(stream, model, run?.modelId ?? model.id);
  if (!run && options?.signal?.aborted) {
    writer.fail("aborted");
    return;
  }

  try {
    if (run) session.late.push(...trailingUserMessages(context));
    else {
      if (!oneShot) session.late = [];
      run = await startRun(model, context, options, session);
    }

    for (;;) {
      const item = await run.next();
      if (item?.type === "roundEnd") {
        session.run = run;
        writer.done("toolUse");
        return;
      }
      if (item) {
        writer.write(item);
        continue;
      }

      const outcome = run.outcome;
      if (outcome?.kind === "aborted") {
        writer.fail("aborted");
        return;
      }
      if (outcome?.kind === "failed") {
        if (!run.resumedChatId || !outcome.canRetry) {
          writer.fail("error", outcome.message);
          return;
        }
        // The chat could not be resumed: rebuild it once from the full Pi context.
        clearCursorSession(session);
        writer.reset();
        run = await startRun(model, context, options, session);
        continue;
      }

      if (
        !oneShot &&
        run.keepsChat &&
        run.chatId &&
        run.chatId !== session.chatId
      ) {
        session.chatId = run.chatId;
        session.workspace = process.cwd();
        session.dirty = true;
      }
      Object.assign(writer.output.usage, run.usage);

      if (oneShot || session.late.length === 0) {
        writer.done("stop");
        return;
      }
      const late = session.late;
      session.late = [];
      writer.write({ type: "blockEnd" });
      run = await startRun(model, context, options, session, late);
    }
  } catch (error) {
    writer.fail(
      options?.signal?.aborted ? "aborted" : "error",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function streamCursorCli(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions | undefined,
  session: CursorSessionState,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  void streamNextMessage(stream, model, context, options, session);
  return stream;
}

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------

function runAgentLogin(agentPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const args: string[] = ["login"];
    const env = { ...process.env, NO_OPEN_BROWSER: "1" };

    const child = spawn(agentPath, args, {
      stdio: "inherit",
      env,
    });

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`agent login exited with code ${code}`));
    });
  });
}

function runAgentStatus(agentPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    const child = spawn(agentPath, ["status"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    child.stdout?.on("data", (c: Buffer) => {
      out += c.toString();
    });
    child.stderr?.on("data", (c: Buffer) => {
      out += c.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", () => resolve(out.trim()));
  });
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default async function (pi: ExtensionAPI) {
  const agentPath =
    process.env.CURSOR_AGENT_PATH ?? process.env.AGENT_PATH ?? "agent";
  let permissionsPrompted = false;
  // Pi can run more than one AgentSession through the same provider
  // registration. The main conversation and Firstmate's supervision branch
  // therefore must not share the Cursor chat resumed by this state. Pi passes
  // the owning session id through SimpleStreamOptions; keep one Cursor state
  // per id and reserve the main state for the session lifecycle hooks below.
  const branchSessions = new Map<string, CursorSessionState>();
  let mainSessionId: string | undefined;
  let mainSession = newCursorSession();

  const sessionForRequest = (
    options: SimpleStreamOptions | undefined,
  ): CursorSessionState => {
    const requestSessionId = options?.sessionId?.trim();
    if (!requestSessionId) return mainSession;

    // Current Pi versions use the session id directly. Some harness layers
    // append their lane name; treating that as the same main session preserves
    // main resume while still keeping any other AgentSession isolated.
    if (
      mainSessionId &&
      (requestSessionId === mainSessionId ||
        requestSessionId.startsWith(`${mainSessionId}:`))
    ) {
      return mainSession;
    }

    let session = branchSessions.get(requestSessionId);
    if (!session) {
      session = newCursorSession();
      branchSessions.set(requestSessionId, session);
    }
    return session;
  };

  const stopAllRuns = () => {
    for (const session of [mainSession, ...branchSessions.values()]) {
      session.run?.stop();
    }
  };

  const promptPermissions = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    permissionsPrompted = true;
    const choice = await ctx.ui.select(
      `Cursor workspace permissions: ${ctx.cwd}`,
      [
        "Trust workspace (read-only)",
        "Trust workspace and allow writes",
        "Keep safe defaults",
      ],
    );
    if (!choice) return;

    delete process.env.CURSOR_AGENT_FORCE;
    if (choice === "Keep safe defaults") {
      delete process.env.CURSOR_AGENT_TRUST;
    } else {
      process.env.CURSOR_AGENT_TRUST = "1";
      if (choice === "Trust workspace and allow writes")
        process.env.CURSOR_AGENT_FORCE = "1";
    }
    ctx.ui.notify(`Cursor permissions updated for this Pi process.`, "info");
  };

  /** Why discovery failed, when it did; the catalog then holds only the static fallback. */
  let discoveryError: string | undefined;
  const discoverModels = async (): Promise<ModelCatalog> => {
    try {
      discoveryError = undefined;
      return new ModelCatalog(await runAgentModels(agentPath));
    } catch (err) {
      discoveryError = err instanceof Error ? err.message : String(err);
      return new ModelCatalog(STATIC_MODELS);
    }
  };
  catalog = await discoverModels();

  const registerCursorProvider = () =>
    pi.registerProvider("cursor", {
      baseUrl: "cli://cursor-agent",
      // Auth is handled by the Cursor CLI (`agent login` or CURSOR_API_KEY).
      // A literal non-empty value is required so Pi 0.77+ considers the
      // provider authenticated. This value is never sent on the wire.
      apiKey: CURSOR_CLI_PLACEHOLDER_API_KEY,
      oauth: {
        name: "Cursor CLI",
        async login() {
          throw new Error(
            "Authenticate with Cursor using `agent login` or /cursor-login",
          );
        },
        async refreshToken(credentials) {
          return { ...credentials, expires: Number.MAX_SAFE_INTEGER };
        },
        getApiKey() {
          return CURSOR_CLI_PLACEHOLDER_API_KEY;
        },
      },
      api: "cursor-cli" as Api,
      models: catalog.providerModels(),
      streamSimple: (model, context, options) =>
        streamCursorCli(model, context, options, sessionForRequest(options)),
    });

  registerCursorProvider();
  registerCursorToolRows(pi);

  /** What is wrong with the model list, for a notice; undefined when it is fine. */
  const modelListProblem = (): string | undefined => {
    if (discoveryError) {
      return `Cursor model discovery failed (${discoveryError}); only the fallback model is listed. Run /cursor-models to try again.`;
    }
    const lost = catalog.unreachable();
    if (lost.length > 0) {
      const sample = lost
        .slice(0, 3)
        .map((def) => def.id)
        .join(", ");
      return `${lost.length} Cursor model variants cannot be selected from Pi (${sample}${lost.length > 3 ? ", ..." : ""}).`;
    }
    return undefined;
  };

  pi.registerCommand("cursor-models", {
    description: "Refresh the Cursor model list (runs `agent models`)",
    handler: async (_args, ctx) => {
      catalog = await discoverModels();
      registerCursorProvider();
      const problem = modelListProblem();
      ctx.ui.notify(
        problem ??
          `Cursor models refreshed: ${catalog.defs.length} variants in ${catalog.lanes.length} models.`,
        problem ? "warning" : "info",
      );
    },
  });

  pi.on("session_start", async (event, ctx) => {
    // A new main session also starts a new supervision branch. Drop all
    // secondary states so a branch from a prior main session cannot survive a
    // /new, /resume, /fork, reload, or process restart.
    stopAllRuns();
    branchSessions.clear();
    mainSessionId = ctx.sessionManager.getSessionId();
    mainSession = newCursorSession();
    const reason = (event as { reason?: string }).reason;
    if (reason !== "new" && reason !== "fork") {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "custom" && entry.customType === "cursor-session") {
          const data = entry.data as
            | { chatId?: unknown; workspace?: unknown }
            | undefined;
          if (typeof data?.chatId === "string" && data.workspace === ctx.cwd) {
            mainSession.chatId = data.chatId;
            mainSession.workspace = ctx.cwd;
          } else {
            mainSession.chatId = undefined;
            mainSession.workspace = undefined;
          }
        }
      }
    }
    if (
      ctx.model?.provider === "cursor" &&
      process.env.CURSOR_AGENT_TRUST !== "1" &&
      !permissionsPrompted
    )
      await promptPermissions(ctx);
    const problem = modelListProblem();
    if (problem && ctx.hasUI) ctx.ui.notify(problem, "warning");
  });

  // Cursor cannot take a message in the middle of a run. As a follow-up it waits in Pi's queue until
  // the run is over, where the user can see it and take it back; steering would put it into the
  // transcript between two rounds that never saw it.
  pi.on("input", async (event, ctx) => {
    if (event.streamingBehavior !== "steer") return { action: "continue" };
    if (ctx.model?.provider !== "cursor") return { action: "continue" };
    pi.sendUserMessage(
      [{ type: "text", text: event.text }, ...(event.images ?? [])],
      {
        deliverAs: "followUp",
        expandPromptTemplates: event.source !== "extension",
      },
    );
    return { action: "handled" };
  });

  pi.on("agent_end", () => mainSession.run?.stop());
  pi.on("session_shutdown", stopAllRuns);

  pi.on("turn_end", (_event, ctx) => {
    // Another provider takes over from here, so Cursor must not go on working beside it.
    if (ctx.model?.provider !== "cursor") mainSession.run?.stop();
    if (!mainSession.dirty) return;
    pi.appendEntry("cursor-session", {
      chatId: mainSession.chatId ?? null,
      workspace: mainSession.workspace ?? null,
    });
    mainSession.dirty = false;
  });

  pi.on("session_compact", () => clearCursorSession(mainSession));
  pi.on("session_tree", () => clearCursorSession(mainSession));

  pi.on("model_select", async (event, ctx) => {
    if (
      event.model.provider === "cursor" &&
      process.env.CURSOR_AGENT_TRUST !== "1" &&
      !permissionsPrompted
    )
      await promptPermissions(ctx);
  });

  pi.registerCommand("cursor-permissions", {
    description: "Configure Cursor workspace trust and write access",
    handler: async (_args, ctx) => promptPermissions(ctx),
  });

  pi.registerCommand("cursor-login", {
    description: "Log in to Cursor (runs `agent login`)",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        "Starting Cursor login (NO_OPEN_BROWSER=1 — copy the URL from the output)…",
        "info",
      );
      try {
        await runAgentLogin(agentPath);
        ctx.ui.notify("Cursor login successful.", "info");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Cursor login failed: ${msg}`, "error");
      }
    },
  });

  pi.registerCommand("cursor-status", {
    description: "Show Cursor authentication status (runs `agent status`)",
    handler: async (_args, ctx) => {
      try {
        const status = await runAgentStatus(agentPath);
        ctx.ui.notify(status || "No output from `agent status`.", "info");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Could not get Cursor status: ${msg}`, "error");
      }
    },
  });

  pi.registerCommand("cursor-logout", {
    description: "Log out of Cursor (runs `agent logout`)",
    handler: async (_args, ctx) => {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(agentPath, ["logout"], {
            stdio: "inherit",
            env: process.env,
          });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`agent logout exited with code ${code}`));
          });
        });
        ctx.ui.notify("Logged out of Cursor.", "info");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Cursor logout failed: ${msg}`, "error");
      }
    },
  });
}

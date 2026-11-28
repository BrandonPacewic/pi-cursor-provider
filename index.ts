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

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { piDiff, registerCursorToolRows } from "./cursor-tool-rows.ts";
import {
  type CursorToolPayload,
  isCursorToolName,
  isHiddenCall,
  mapCall,
  mapResult,
  needsResultToChooseRow,
  offersTools,
  toolCallId,
  toolKey,
  toolResults,
  unfinishedResult,
} from "./cursor-tools.ts";
import {
  ModelCallCounter,
  parseCursorUsage,
  requestUsage,
} from "./cursor-usage.ts";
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
const MAX_STDERR_CHARS = 100_000;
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

function terminate(child: ChildProcess): void {
  child.kill("SIGTERM");
  const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  kill.unref();
  child.once("close", () => clearTimeout(kill));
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

function spawnAgentPrint(
  agentPath: string,
  args: string[],
  prompt: string,
): ChildProcess {
  const child = spawn(agentPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(prompt, "utf8");
  return child;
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

  for (const msg of context.messages) {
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

  const prompt = lines.join("\n\n");
  if (prompt.length > maxPromptChars()) {
    throw new Error(`Prompt exceeds the ${maxPromptChars()} character limit`);
  }
  return prompt;
}

async function serializeLatestUserMessage(
  context: Context,
  state: PromptTempFiles,
): Promise<string> {
  const message = context.messages.findLast((msg) => msg.role === "user");
  if (!message) return serializeContext(context, state);
  return typeof message.content === "string"
    ? message.content
    : serializeContentBlocks(message.content, state);
}

// ---------------------------------------------------------------------------
// NDJSON event types — Cursor CLI stream-json shape
// ---------------------------------------------------------------------------

interface CursorAssistantEvent {
  type: "assistant";
  message: {
    role: "assistant";
    content: Array<{ type: "text"; text: string }>;
  };
  session_id: string;
  timestamp_ms?: number;
  model_call_id?: string;
}

interface CursorToolCallEvent {
  type: "tool_call";
  subtype: "started" | "completed";
  /** Cursor's id for the call; it has a newline and a suffix, see `toolCallId`. */
  call_id?: string;
  tool_call: Record<string, unknown>;
}

interface CursorThinkingEvent {
  type: "thinking";
  subtype: "delta" | "completed";
  text?: string;
}

interface CursorResultEvent {
  type: "result";
  subtype: string;
  duration_ms: number;
  session_id?: string;
  /** Tokens summed over every model call of the run, see cursor-usage.ts. */
  usage?: unknown;
}

interface CursorSessionState {
  chatId?: string;
  workspace?: string;
  dirty: boolean;
}

function clearCursorSession(session: CursorSessionState): void {
  session.chatId = undefined;
  session.workspace = undefined;
  session.dirty = true;
}

type CursorStreamEvent =
  | CursorAssistantEvent
  | CursorToolCallEvent
  | CursorResultEvent
  | { type: string };

function parseLine(line: string): CursorStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as CursorStreamEvent;
  } catch {
    return null;
  }
}

/**
 * With --stream-partial-output, only timestamped deltas without model_call_id
 * contain new text. Buffered flushes are duplicates and must be skipped.
 * Aggregated mode (no partial flag) emits one unique assistant event per segment.
 */
function isNewAssistantDelta(event: CursorAssistantEvent): boolean {
  const hasTs = typeof event.timestamp_ms === "number";
  const hasMc =
    typeof event.model_call_id === "string" && event.model_call_id.length > 0;
  if (hasTs || hasMc) return hasTs && !hasMc;
  return true;
}

/**
 * Cursor may emit either true token deltas or growing snapshots of the same
 * segment. Convert a new assistant payload into the unseen suffix only.
 */
function assistantTextDelta(previous: string, incoming: string): string {
  if (!incoming) return "";
  if (!previous) return incoming;
  if (incoming === previous) return "";
  if (incoming.startsWith(previous)) return incoming.slice(previous.length);
  if (previous.startsWith(incoming)) return "";
  return incoming;
}

// ---------------------------------------------------------------------------
// streamSimple — the custom backend for the cursor provider
// ---------------------------------------------------------------------------

function streamCursorCli(
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions | undefined,
  session: CursorSessionState,
  allowResumeFallback = true,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  (async () => {
    const startTime = Date.now();
    let firstTokenTime: number | undefined;

    const output: AssistantMessage & { duration?: number; ttft?: number } = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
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

    const setTiming = () => {
      output.duration = Date.now() - startTime;
      output.ttft =
        firstTokenTime != null ? firstTokenTime - startTime : undefined;
    };

    const promptTempFiles: PromptTempFiles = { dir: null, imageCount: 0 };

    try {
      const agentPath =
        process.env["CURSOR_AGENT_PATH"] ??
        process.env["AGENT_PATH"] ??
        "agent";

      const workspacePath = process.cwd();
      // A request that offers no tools is a one-off, such as the summary Pi asks for
      // when it compacts or switches branches. It carries all the text it works on
      // in one message, so it runs in a chat of its own. Resumed, that text would be
      // piled onto the conversation's chat (past the point where Haiku's price
      // steps up, for one) and the summary's question and answer would stay in it.
      const oneShot = !offersTools(context);
      const chatId = oneShot ? undefined : session.chatId;
      const prompt = chatId
        ? await serializeLatestUserMessage(context, promptTempFiles)
        : await serializeContext(context, promptTempFiles);
      const reasoningLevel = (options as { reasoning?: string })?.reasoning;
      const cliModelId = catalog.toCursorId(model.id, reasoningLevel);

      const args = [
        "--print",
        "--output-format",
        "stream-json",
        "--stream-partial-output",
        "--model",
        cliModelId,
        "--workspace",
        workspacePath,
      ];

      if (chatId) args.push("--resume", chatId);

      if (process.env["CURSOR_AGENT_TRUST"] === "1") {
        args.push("--trust", "--approve-mcps");
      }
      if (process.env["CURSOR_AGENT_FORCE"] === "1") {
        args.push("--force");
      }

      stream.push({ type: "start", partial: output });

      const child = spawnAgentPrint(agentPath, args, prompt);
      const timeoutMs = requestTimeoutMs();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        terminate(child);
      }, timeoutMs);

      const onAbort = () => {
        terminate(child);
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk}`.slice(-MAX_STDERR_CHARS);
      });

      let textBlockOpen = false;
      let thinkingBlockOpen = false;
      let currentBlockText = "";
      let segmentText = "";
      let responseSessionId: string | undefined;
      let runUsage: ReturnType<typeof parseCursorUsage>;
      const modelCalls = new ModelCallCounter();
      let malformedLines = 0;
      // Cursor's tool calls, by Cursor's call id, until Pi has a block for each one.
      const toolCalls = new Map<
        string,
        {
          piId?: string;
          cliKey: string;
          payload: CursorToolPayload;
          done: boolean;
        }
      >();
      const usedToolIds = new Set<string>();

      const closeTextBlock = () => {
        if (!textBlockOpen) return;
        const idx = output.content.length - 1;
        stream.push({
          type: "text_end",
          contentIndex: idx,
          content: currentBlockText,
          partial: output,
        });
        textBlockOpen = false;
        currentBlockText = "";
      };

      const closeThinkingBlock = () => {
        if (!thinkingBlockOpen) return;
        const idx = output.content.length - 1;
        stream.push({
          type: "thinking_end",
          contentIndex: idx,
          content: currentBlockText,
          partial: output,
        });
        thinkingBlockOpen = false;
        currentBlockText = "";
      };

      const closeOpenBlock = () => {
        closeTextBlock();
        closeThinkingBlock();
      };

      /** Whether Cursor produced an answer or a tool call, as opposed to nothing the user can see. */
      const hasVisibleOutput = () =>
        output.content.some(
          (block) =>
            block.type === "toolCall" ||
            (block.type === "text" && block.text.length > 0),
        );

      const appendText = (delta: string) => {
        if (!delta) return;
        if (firstTokenTime === undefined) firstTokenTime = Date.now();
        closeThinkingBlock();
        if (!textBlockOpen) {
          output.content.push({ type: "text", text: "" });
          const idx = output.content.length - 1;
          stream.push({
            type: "text_start",
            contentIndex: idx,
            partial: output,
          });
          textBlockOpen = true;
        }
        const idx = output.content.length - 1;
        const textBlock = output.content[idx] as TextContent;
        textBlock.text += delta;
        currentBlockText += delta;
        stream.push({
          type: "text_delta",
          contentIndex: idx,
          delta,
          partial: output,
        });
      };

      const appendThinking = (delta: string) => {
        if (!delta) return;
        if (firstTokenTime === undefined) firstTokenTime = Date.now();
        closeTextBlock();
        if (!thinkingBlockOpen) {
          output.content.push({ type: "thinking", thinking: "" });
          const idx = output.content.length - 1;
          stream.push({
            type: "thinking_start",
            contentIndex: idx,
            partial: output,
          });
          thinkingBlockOpen = true;
        }
        const idx = output.content.length - 1;
        const thinkingBlock = output.content[idx] as ThinkingContent;
        thinkingBlock.thinking += delta;
        currentBlockText += delta;
        stream.push({
          type: "thinking_delta",
          contentIndex: idx,
          delta,
          partial: output,
        });
      };

      /** A Pi tool call block for a Cursor tool call, so Pi draws it as a tool row. */
      const addToolCall = (
        callId: string,
        call: { piId?: string; cliKey: string; payload: CursorToolPayload },
      ) => {
        if (firstTokenTime === undefined) firstTokenTime = Date.now();
        closeOpenBlock();
        const mapped = mapCall(call.cliKey, call.payload);
        const id = toolCallId(callId, usedToolIds);
        usedToolIds.add(id);
        call.piId = id;
        output.content.push({
          type: "toolCall",
          id,
          name: mapped.name,
          arguments: {},
        });
        const idx = output.content.length - 1;
        stream.push({
          type: "toolcall_start",
          contentIndex: idx,
          partial: output,
        });
        const block = output.content[idx] as ToolCall;
        block.arguments = mapped.args as ToolCall["arguments"];
        stream.push({
          type: "toolcall_delta",
          contentIndex: idx,
          delta: JSON.stringify(mapped.args),
          partial: output,
        });
        stream.push({
          type: "toolcall_end",
          contentIndex: idx,
          toolCall: block,
          partial: output,
        });
      };

      const stdout = child.stdout;
      if (!stdout) throw new Error("Cursor CLI stdout pipe is unavailable");
      const rl = createInterface({ input: stdout, crlfDelay: Infinity });

      rl.on("line", (line: string) => {
        const event = parseLine(line);
        if (!event) {
          if (line.trim()) malformedLines += 1;
          return;
        }

        if (event.type === "assistant") {
          const ae = event as CursorAssistantEvent;
          responseSessionId = ae.session_id || responseSessionId;
          if (!isNewAssistantDelta(ae)) return;
          for (const block of ae.message.content) {
            if (block.type !== "text") continue;
            const delta = assistantTextDelta(segmentText, block.text);
            if (!delta) continue;
            segmentText += delta;
            appendText(delta);
          }
          return;
        }

        if (event.type === "result") {
          responseSessionId =
            (event as CursorResultEvent).session_id || responseSessionId;
          runUsage = parseCursorUsage((event as CursorResultEvent).usage);
          return;
        }

        if (event.type === "thinking") {
          const te = event as CursorThinkingEvent;
          if (te.subtype === "delta" && te.text) {
            appendThinking(te.text);
          } else if (te.subtype === "completed") {
            closeThinkingBlock();
          }
          return;
        }

        if (event.type === "tool_call") {
          const tce = event as CursorToolCallEvent;
          // Count every call, hidden ones too: each is a model call.
          if (tce.subtype === "started") modelCalls.toolStarted();
          else if (tce.subtype === "completed") modelCalls.toolCompleted();
          const cliKey = toolKey(tce.tool_call);
          if (!cliKey || isHiddenCall(cliKey)) return;
          const payload = tce.tool_call[cliKey] as CursorToolPayload;
          const siblingId = tce.tool_call["toolCallId"];
          const callId =
            tce.call_id ??
            (typeof siblingId === "string" ? siblingId : undefined) ??
            `${cliKey}-${toolCalls.size}`;
          let call = toolCalls.get(callId);
          if (!call) {
            call = { cliKey, payload, done: false };
            toolCalls.set(callId, call);
          }
          if (tce.subtype === "started") {
            // Text after a tool call is a new segment of the answer.
            segmentText = "";
            closeOpenBlock();
            // A file change is a write row or an edit row depending on its result.
            if (!needsResultToChooseRow(cliKey)) addToolCall(callId, call);
            return;
          }
          if (tce.subtype === "completed") {
            call.payload = payload;
            call.done = true;
            if (!call.piId) addToolCall(callId, call);
            if (call.piId) {
              toolResults.set(call.piId, mapResult(cliKey, payload, piDiff));
            }
          }
        }
      });

      await new Promise<void>((resolve) => {
        let settled = false;
        child.on("close", async (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          options?.signal?.removeEventListener("abort", onAbort);

          closeOpenBlock();

          if (options?.signal?.aborted) {
            output.stopReason = "aborted";
            setTiming();
            stream.push({ type: "error", reason: "aborted", error: output });
            stream.end();
            resolve();
            return;
          }

          if (code !== 0 || timedOut) {
            if (
              chatId &&
              allowResumeFallback &&
              !timedOut &&
              !hasVisibleOutput()
            ) {
              session.chatId = undefined;
              session.workspace = undefined;
              session.dirty = true;
              const retry = streamCursorCli(
                model,
                context,
                options,
                session,
                false,
              );
              for await (const event of retry) {
                if (event.type !== "start") stream.push(event);
              }
              stream.end();
              resolve();
              return;
            }
            output.stopReason = "error";
            output.errorMessage = timedOut
              ? `Cursor CLI timed out after ${timeoutMs}ms`
              : stderr.trim() || `Cursor CLI exited with code ${code}`;
            setTiming();
            stream.push({ type: "error", reason: "error", error: output });
            stream.end();
            resolve();
            return;
          }

          if (!hasVisibleOutput()) {
            output.stopReason = "error";
            output.errorMessage = malformedLines
              ? `Cursor CLI produced no assistant output (${malformedLines} malformed stream lines)`
              : "Cursor CLI produced no assistant output";
            setTiming();
            stream.push({ type: "error", reason: "error", error: output });
            stream.end();
            resolve();
            return;
          }

          if (
            !oneShot &&
            responseSessionId &&
            responseSessionId !== session.chatId
          ) {
            session.chatId = responseSessionId;
            session.workspace = workspacePath;
            session.dirty = true;
          }
          // A tool call that never reported a result still needs one for Pi to show.
          for (const call of toolCalls.values()) {
            if (call.piId && !call.done) {
              toolResults.set(call.piId, unfinishedResult());
            }
          }
          // Pi reads usage as one request's size, so give it the average call.
          if (runUsage) {
            Object.assign(
              output.usage,
              requestUsage(runUsage, modelCalls.calls),
            );
          }
          const reason = output.content.some(
            (block) => block.type === "toolCall",
          )
            ? "toolUse"
            : "stop";
          output.stopReason = reason;
          setTiming();
          stream.push({ type: "done", reason, message: output });
          stream.end();
          resolve();
        });

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          options?.signal?.removeEventListener("abort", onAbort);
          output.stopReason = "error";
          output.errorMessage = err.message;
          setTiming();
          stream.push({ type: "error", reason: "error", error: output });
          stream.end();
          resolve();
        });
      });
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage =
        error instanceof Error ? error.message : String(error);
      setTiming();
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    } finally {
      await cleanupPromptTempFiles(promptTempFiles);
    }
  })();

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
    process.env["CURSOR_AGENT_PATH"] ?? process.env["AGENT_PATH"] ?? "agent";
  let permissionsPrompted = false;
  // Pi can run more than one AgentSession through the same provider
  // registration. The main conversation and Firstmate's supervision branch
  // therefore must not share the Cursor chat resumed by this state. Pi passes
  // the owning session id through SimpleStreamOptions; keep one Cursor state
  // per id and reserve the main state for the session lifecycle hooks below.
  const branchSessions = new Map<string, CursorSessionState>();
  let mainSessionId: string | undefined;
  let mainSession: CursorSessionState = { dirty: false };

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
      session = { dirty: false };
      branchSessions.set(requestSessionId, session);
    }
    return session;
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

    delete process.env["CURSOR_AGENT_FORCE"];
    if (choice === "Keep safe defaults") {
      delete process.env["CURSOR_AGENT_TRUST"];
    } else {
      process.env["CURSOR_AGENT_TRUST"] = "1";
      if (choice === "Trust workspace and allow writes")
        process.env["CURSOR_AGENT_FORCE"] = "1";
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
    branchSessions.clear();
    mainSessionId = ctx.sessionManager.getSessionId();
    mainSession = { dirty: false };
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
      process.env["CURSOR_AGENT_TRUST"] !== "1" &&
      !permissionsPrompted
    )
      await promptPermissions(ctx);
    const problem = modelListProblem();
    if (problem && ctx.hasUI) ctx.ui.notify(problem, "warning");
  });

  pi.on("turn_end", () => {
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
      process.env["CURSOR_AGENT_TRUST"] !== "1" &&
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

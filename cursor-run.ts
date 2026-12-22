/**
 * One run of the Cursor CLI, read a Pi turn at a time.
 *
 * Cursor answers a prompt with many model calls, running its tools between them, in one process.
 * Pi expects one assistant message per model call, followed by the results of its tools, and draws
 * each message above its tool rows. So the run outlives the Pi request that started it: the stream
 * takes items up to a `roundEnd`, ends its message there, and the next request takes the rest.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  type CursorToolPayload,
  type DiffFunction,
  isHiddenCall,
  type MappedCall,
  mapCall,
  mapResult,
  needsResultToChooseRow,
  type ToolResultStore,
  toolCallId,
  toolKey,
  unfinishedResult,
} from "./cursor-tools.ts";
import {
  ModelCallCounter,
  parseCursorUsage,
  type RequestUsage,
  requestUsage,
} from "./cursor-usage.ts";

const MAX_STDERR_CHARS = 100_000;

export function terminate(child: ChildProcess): void {
  child.kill("SIGTERM");
  const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  kill.unref();
  child.once("close", () => clearTimeout(kill));
}

// ---------------------------------------------------------------------------
// NDJSON event types: Cursor CLI stream-json shape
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

type CursorStreamEvent =
  | CursorAssistantEvent
  | CursorToolCallEvent
  | CursorThinkingEvent
  | CursorResultEvent;

function parseLine(line: string): CursorStreamEvent | null {
  try {
    return JSON.parse(line) as CursorStreamEvent;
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
// The run
// ---------------------------------------------------------------------------

export type RunItem =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  /** The open text or thinking block is complete. */
  | { type: "blockEnd" }
  | { type: "toolCall"; id: string; call: MappedCall }
  /** The model call is over: what follows was written after seeing its tool results. */
  | { type: "roundEnd" };

export type RunOutcome =
  | { kind: "ok" }
  | { kind: "aborted" }
  | { kind: "failed"; message: string; canRetry: boolean };

export interface CursorRunOptions {
  agentPath: string;
  args: string[];
  prompt: string;
  /** The Pi model id the run was started with. */
  modelId: string;
  /** The Cursor chat the run resumes, if any. */
  resumedChatId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Whether to report tool calls and rounds; off for a request that offers no tools. */
  showTools: boolean;
  results: ToolResultStore;
  diff: DiffFunction;
  /** Called once the process is gone. */
  onClose?: () => void;
}

interface TrackedCall {
  piId?: string;
  done: boolean;
}

export class CursorRun {
  readonly modelId: string;
  readonly resumedChatId: string | undefined;
  /** The chat Cursor reported, which a later run can resume. */
  chatId: string | undefined;
  /** False once Pi has rewritten the conversation, as when it compacts, so the chat is out of date. */
  keepsChat = true;
  /** Whether Cursor produced an answer or a tool call, as opposed to nothing the user can see. */
  hasVisibleOutput = false;
  outcome: RunOutcome | undefined;

  private readonly options: CursorRunOptions;
  private readonly child: ChildProcess;
  private readonly timeout: NodeJS.Timeout;
  private readonly items: RunItem[] = [];
  private wake: (() => void) | undefined;

  private readonly modelCalls = new ModelCallCounter();
  private readonly toolCalls = new Map<string, TrackedCall>();
  private readonly usedToolIds = new Set<string>();
  private runUsage: ReturnType<typeof parseCursorUsage>;
  private segmentText = "";
  /** Whether the current round has a tool call, so that only more tool calls may join it. */
  private roundHasTools = false;
  private stderr = "";
  private malformedLines = 0;
  private timedOut = false;
  private stopRequested = false;

  constructor(options: CursorRunOptions) {
    this.options = options;
    this.modelId = options.modelId;
    this.resumedChatId = options.resumedChatId;

    this.child = spawn(options.agentPath, options.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.child.stdin?.on("error", () => {});
    this.child.stdin?.end(options.prompt, "utf8");
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-MAX_STDERR_CHARS);
    });
    this.timeout = setTimeout(() => {
      this.timedOut = true;
      terminate(this.child);
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", this.stop, { once: true });

    if (this.child.stdout) {
      createInterface({
        input: this.child.stdout,
        crlfDelay: Number.POSITIVE_INFINITY,
      }).on("line", (line) => this.readLine(line));
    }
    this.child.on("close", (code) => this.finish(this.closeOutcome(code)));
    this.child.on("error", (error) =>
      this.finish({ kind: "failed", message: error.message, canRetry: false }),
    );
  }

  get stopped(): boolean {
    return this.stopRequested;
  }

  /** The next item, waiting for Cursor if need be; undefined once the run is over. */
  async next(): Promise<RunItem | undefined> {
    while (this.items.length === 0 && !this.outcome) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    return this.items.shift();
  }

  /** End the run early. Pi must not wait for tool calls that will now never report. */
  readonly stop = (): void => {
    if (this.stopRequested || this.outcome) return;
    this.stopRequested = true;
    this.settleUnfinishedCalls();
    terminate(this.child);
  };

  /** Pi reads usage as one request's size, so this is the average call of the run. */
  get usage(): RequestUsage | undefined {
    return this.runUsage && requestUsage(this.runUsage, this.modelCalls.calls);
  }

  private push(item: RunItem): void {
    this.items.push(item);
    this.notify();
  }

  private notify(): void {
    this.wake?.();
    this.wake = undefined;
  }

  private endRound(): void {
    if (!this.roundHasTools) return;
    this.roundHasTools = false;
    this.push({ type: "roundEnd" });
  }

  private readLine(line: string): void {
    if (!line.trim()) return;
    const event = parseLine(line);
    if (!event) {
      this.malformedLines += 1;
      return;
    }
    switch (event.type) {
      case "assistant":
        this.readAssistant(event);
        break;
      case "thinking":
        this.readThinking(event);
        break;
      case "tool_call":
        this.readToolCall(event);
        break;
      case "result":
        this.chatId = event.session_id || this.chatId;
        this.runUsage = parseCursorUsage(event.usage);
    }
  }

  private readAssistant(event: CursorAssistantEvent): void {
    this.chatId = event.session_id || this.chatId;
    if (!isNewAssistantDelta(event)) return;
    for (const block of event.message.content) {
      if (block.type !== "text") continue;
      const delta = assistantTextDelta(this.segmentText, block.text);
      if (!delta) continue;
      this.endRound();
      this.segmentText += delta;
      this.hasVisibleOutput = true;
      this.push({ type: "text", delta });
    }
  }

  private readThinking(event: CursorThinkingEvent): void {
    if (event.subtype === "completed") {
      this.push({ type: "blockEnd" });
    } else if (event.text) {
      this.endRound();
      this.push({ type: "thinking", delta: event.text });
    }
  }

  private readToolCall(event: CursorToolCallEvent): void {
    // Count every call, hidden ones too: each is a model call.
    if (event.subtype === "started") this.modelCalls.toolStarted();
    else this.modelCalls.toolCompleted();

    const cliKey = toolKey(event.tool_call);
    if (!cliKey || isHiddenCall(cliKey)) return;
    const payload = event.tool_call[cliKey] as CursorToolPayload;
    const siblingId = event.tool_call.toolCallId;
    const callId =
      event.call_id ??
      (typeof siblingId === "string" ? siblingId : undefined) ??
      `${cliKey}-${this.toolCalls.size}`;
    let call = this.toolCalls.get(callId);
    if (!call) {
      call = { done: false };
      this.toolCalls.set(callId, call);
    }

    if (event.subtype === "started") {
      // Text after a tool call is a new segment of the answer.
      this.segmentText = "";
      this.push({ type: "blockEnd" });
      // A file change is a write row or an edit row depending on its result.
      if (!needsResultToChooseRow(cliKey)) {
        this.addToolCall(callId, call, cliKey, payload);
      }
      return;
    }

    call.done = true;
    if (!call.piId) this.addToolCall(callId, call, cliKey, payload);
    if (call.piId) {
      this.options.results.set(
        call.piId,
        mapResult(cliKey, payload, this.options.diff),
      );
    }
    this.endRound();
  }

  private addToolCall(
    callId: string,
    call: TrackedCall,
    cliKey: string,
    payload: CursorToolPayload,
  ): void {
    if (!this.options.showTools) return;
    const id = toolCallId(callId, this.usedToolIds);
    this.usedToolIds.add(id);
    call.piId = id;
    this.options.results.expect(id);
    this.hasVisibleOutput = true;
    this.roundHasTools = true;
    this.push({ type: "toolCall", id, call: mapCall(cliKey, payload) });
  }

  private settleUnfinishedCalls(): void {
    for (const call of this.toolCalls.values()) {
      if (!call.piId || call.done) continue;
      call.done = true;
      this.options.results.set(call.piId, unfinishedResult());
    }
  }

  private closeOutcome(code: number | null): RunOutcome {
    if (this.stopRequested) return { kind: "aborted" };
    if (this.timedOut) {
      return {
        kind: "failed",
        message: `Cursor CLI timed out after ${this.options.timeoutMs}ms`,
        canRetry: false,
      };
    }
    if (code !== 0) {
      return {
        kind: "failed",
        message: this.stderr.trim() || `Cursor CLI exited with code ${code}`,
        canRetry: !this.hasVisibleOutput,
      };
    }
    if (!this.hasVisibleOutput) {
      return {
        kind: "failed",
        message: this.malformedLines
          ? `Cursor CLI produced no assistant output (${this.malformedLines} malformed stream lines)`
          : "Cursor CLI produced no assistant output",
        canRetry: false,
      };
    }
    return { kind: "ok" };
  }

  private finish(outcome: RunOutcome): void {
    if (this.outcome) return;
    clearTimeout(this.timeout);
    this.options.signal?.removeEventListener("abort", this.stop);
    this.settleUnfinishedCalls();
    // A failed run ends its open message with the reason instead, which Pi shows on the rows.
    if (outcome.kind === "ok") this.endRound();
    this.outcome = outcome;
    this.notify();
    this.options.onClose?.();
  }
}

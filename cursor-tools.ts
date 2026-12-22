/**
 * Cursor's own tools, as Pi tool rows.
 *
 * Cursor runs its tools itself. Pi only needs to show them. Each Cursor tool call becomes a Pi
 * `toolCall` block on the assistant message, and the result Cursor reports is held here for when Pi
 * "executes" that call. The proxy tools in `cursor-tool-rows.ts` execute by handing the held
 * result back, so Pi renders its normal bash, read, edit, write, find, grep and ls rows.
 *
 * This file has no Pi runtime imports, so it can be tested against real Cursor events.
 */

/** Registered proxy tool names, by kind. */
export const CURSOR_TOOL = {
  bash: "cursor_bash",
  read: "cursor_read",
  write: "cursor_write",
  edit: "cursor_edit",
  find: "cursor_find",
  grep: "cursor_grep",
  ls: "cursor_ls",
  delete: "cursor_delete",
  other: "cursor_tool",
} as const;

export type CursorToolName = (typeof CURSOR_TOOL)[keyof typeof CURSOR_TOOL];

export const CURSOR_TOOL_NAMES: readonly CursorToolName[] =
  Object.values(CURSOR_TOOL);

export function isCursorToolName(name: string): name is CursorToolName {
  return (CURSOR_TOOL_NAMES as readonly string[]).includes(name);
}

/** The payload under `tool_call.<key>` in a Cursor stream-json tool event. */
export interface CursorToolPayload {
  args?: Record<string, unknown>;
  /** Present on `function` calls. */
  name?: string;
  /** Present on `function` calls: a JSON string. */
  arguments?: string;
  result?: Record<string, unknown>;
}

/**
 * The key of the tool payload in a `tool_call` event's `tool_call` object. Beside it sit
 * `hookAdditionalContexts`, `toolCallId`, `startedAtMs` and `completedAtMs`.
 */
export function toolKey(toolCall: Record<string, unknown>): string | undefined {
  const keys = Object.keys(toolCall).filter(
    (key) => record(toolCall[key]) !== undefined,
  );
  return (
    keys.find((key) => key === "function" || key.endsWith("ToolCall")) ??
    keys[0]
  );
}

export interface MappedCall {
  name: CursorToolName;
  args: Record<string, unknown>;
}

/** What Pi shows once a call has run. */
export interface CapturedToolResult {
  text: string;
  isError: boolean;
  details: Record<string, unknown>;
}

/** Cursor's internal tool discovery, not something the user asked for. */
const HIDDEN_CALLS: ReadonlySet<string> = new Set(["getMcpToolsToolCall"]);

export function isHiddenCall(cliKey: string): boolean {
  return HIDDEN_CALLS.has(cliKey);
}

/**
 * Whether the row for this call can only be chosen once Cursor has reported the result.
 * A file change is a `write` row when it created the file and an `edit` row when it changed it,
 * and Cursor sends both as `editToolCall`.
 */
export function needsResultToChooseRow(cliKey: string): boolean {
  return cliKey === "editToolCall";
}

const DISPLAY_NAMES: Record<string, string> = {
  shellToolCall: "Shell",
  readToolCall: "Read",
  editToolCall: "Edit",
  writeToolCall: "Write",
  deleteToolCall: "Delete",
  grepToolCall: "Grep",
  globToolCall: "Glob",
  lsToolCall: "Ls",
  todoToolCall: "Todo",
  updateTodosToolCall: "UpdateTodos",
  findToolCall: "Find",
  webFetchToolCall: "WebFetch",
  webSearchToolCall: "WebSearch",
  taskToolCall: "Task",
  generateImageToolCall: "GenerateImage",
};

function displayName(cliKey: string, payload: CursorToolPayload): string {
  if (cliKey === "function") return payload.name ?? "Function";
  return DISPLAY_NAMES[cliKey] ?? cliKey.replace(/ToolCall$/, "");
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function brief(value: unknown, max = 100): string {
  if (value == null) return "";
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

const PRIMARY_ARGS = [
  "path",
  "command",
  "pattern",
  "globPattern",
  "glob_pattern",
  "url",
  "search_term",
  "searchTerm",
  "query",
  "target_directory",
  "targetDirectory",
  "arguments",
];

function summarize(args: Record<string, unknown>): string {
  for (const key of PRIMARY_ARGS) {
    const value = brief(args[key]);
    if (value) return value;
  }
  const rest = brief(args);
  return rest === "{}" ? "" : rest;
}

function functionArgs(payload: CursorToolPayload): Record<string, unknown> {
  if (payload.args) return payload.args;
  if (!payload.arguments) return {};
  try {
    return record(JSON.parse(payload.arguments)) ?? {};
  } catch {
    return { arguments: payload.arguments };
  }
}

/**
 * The Pi tool call for a Cursor tool call. The arguments are shaped for Pi's own renderers, which
 * read `command`, `path`, `pattern` and `content`.
 */
export function mapCall(
  cliKey: string,
  payload: CursorToolPayload,
): MappedCall {
  const args = payload.args ?? {};
  switch (cliKey) {
    case "shellToolCall":
      return {
        name: CURSOR_TOOL.bash,
        args: { command: text(args.command) ?? "" },
      };
    case "readToolCall": {
      const mapped: Record<string, unknown> = {
        path: text(args.path) ?? "",
      };
      const offset = count(args.offset);
      const limit = count(args.limit);
      if (offset !== undefined) mapped.offset = offset;
      if (limit !== undefined) mapped.limit = limit;
      return { name: CURSOR_TOOL.read, args: mapped };
    }
    case "editToolCall":
    case "writeToolCall": {
      const path = text(args.path) ?? "";
      const success = record(payload.result?.success);
      const created =
        cliKey === "writeToolCall" ||
        (success !== undefined &&
          success.beforeFullFileContent === undefined);
      if (!created) return { name: CURSOR_TOOL.edit, args: { path } };
      const content =
        text(success?.afterFullFileContent) ??
        text(args.streamContent) ??
        text(args.contents) ??
        text(args.content) ??
        "";
      return { name: CURSOR_TOOL.write, args: { path, content } };
    }
    case "globToolCall": {
      const mapped: Record<string, unknown> = {
        pattern: text(args.globPattern) ?? text(args.glob_pattern) ?? "",
      };
      const path =
        text(args.targetDirectory) ?? text(args.target_directory);
      if (path) mapped.path = path;
      return { name: CURSOR_TOOL.find, args: mapped };
    }
    case "grepToolCall": {
      const mapped: Record<string, unknown> = {
        pattern: text(args.pattern) ?? "",
      };
      const path = text(args.path);
      const glob = text(args.glob);
      if (path) mapped.path = path;
      if (glob) mapped.glob = glob;
      return { name: CURSOR_TOOL.grep, args: mapped };
    }
    case "lsToolCall": {
      const path =
        text(args.path) ??
        text(args.targetDirectory) ??
        text(args.target_directory);
      return { name: CURSOR_TOOL.ls, args: path ? { path } : {} };
    }
    case "deleteToolCall":
      return {
        name: CURSOR_TOOL.delete,
        args: { path: text(args.path) ?? "" },
      };
    default: {
      const input = cliKey === "function" ? functionArgs(payload) : args;
      return {
        name: CURSOR_TOOL.other,
        args: {
          tool: displayName(cliKey, payload),
          summary: summarize(input),
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/** Pi's default limits for tool output; Cursor's can be far larger. */
export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024;

export interface OutputTruncation {
  truncated: true;
  truncatedBy: "lines" | "bytes";
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: false;
  firstLineExceedsLimit: false;
  maxLines: number;
  maxBytes: number;
}

/** Keep the start (`head`) or the end (`tail`) of output that is over Pi's limits. */
export function limitOutput(
  value: string,
  keep: "head" | "tail",
): { text: string; truncation?: OutputTruncation } {
  const lines = value.split("\n");
  const totalBytes = Buffer.byteLength(value, "utf8");
  if (lines.length <= MAX_OUTPUT_LINES && totalBytes <= MAX_OUTPUT_BYTES) {
    return { text: value };
  }

  const picked: string[] = [];
  let bytes = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (const line of keep === "head" ? lines : [...lines].reverse()) {
    if (picked.length >= MAX_OUTPUT_LINES) break;
    const lineBytes =
      Buffer.byteLength(line, "utf8") + (picked.length > 0 ? 1 : 0);
    if (bytes + lineBytes > MAX_OUTPUT_BYTES) {
      truncatedBy = "bytes";
      break;
    }
    picked.push(line);
    bytes += lineBytes;
  }
  if (keep === "tail") picked.reverse();

  let kept = picked.join("\n");
  if (picked.length === 0) {
    // One line is over the byte limit by itself.
    kept =
      keep === "head"
        ? value.slice(0, MAX_OUTPUT_BYTES)
        : value.slice(-MAX_OUTPUT_BYTES);
    truncatedBy = "bytes";
  }
  return {
    text: kept,
    truncation: {
      truncated: true,
      truncatedBy,
      totalLines: lines.length,
      totalBytes,
      outputLines: kept.split("\n").length,
      outputBytes: Buffer.byteLength(kept, "utf8"),
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines: MAX_OUTPUT_LINES,
      maxBytes: MAX_OUTPUT_BYTES,
    },
  };
}

/** Pi's edit diff format, as produced by Pi's own `generateDiffString`. */
export type DiffFunction = (
  before: string,
  after: string,
) => { diff: string; firstChangedLine?: number };

/** A diff over this many lines is cut: Pi's edit row shows the whole diff. */
const MAX_DIFF_LINES = 200;

function capDiff(diff: string): string {
  const lines = diff.split("\n");
  if (lines.length <= MAX_DIFF_LINES) return diff;
  const hidden = lines.length - MAX_DIFF_LINES;
  return `${lines.slice(0, MAX_DIFF_LINES).join("\n")}\n... ${hidden} more diff lines`;
}

function failureText(value: unknown): string {
  if (typeof value === "string" && value) return value;
  const obj = record(value);
  if (!obj) return "The tool failed.";
  for (const key of ["message", "error", "reason", "errorMessage"]) {
    const found = text(obj[key]);
    if (found) return found;
  }
  const output = [text(obj.stderr), text(obj.stdout)]
    .filter((part): part is string => Boolean(part))
    .join("");
  return output.trim() ? output : brief(obj, 400);
}

function shellText(result: Record<string, unknown>): string {
  return (
    text(result.interleavedOutput) ??
    `${text(result.stdout) ?? ""}${text(result.stderr) ?? ""}`
  );
}

function filePath(file: unknown): string {
  return String(file ?? "").replace(/^\.\//, "");
}

function grepText(success: Record<string, unknown>): string {
  const lines: string[] = [];
  const shown = (entry: Record<string, unknown>) => {
    const content = record(entry.content);
    for (const file of Array.isArray(content?.matches)
      ? content.matches
      : []) {
      const group = record(file);
      for (const match of Array.isArray(group?.matches)
        ? group.matches
        : []) {
        const hit = record(match);
        if (!hit) continue;
        const marker = hit.isContextLine === true ? "-" : ":";
        lines.push(
          `${filePath(group?.file)}${marker}${hit.lineNumber ?? "?"}${marker} ${text(hit.content) ?? ""}`,
        );
      }
    }
    for (const file of Array.isArray(content?.files)
      ? content.files
      : []) {
      lines.push(filePath(record(file)?.path ?? file));
    }
  };
  for (const entry of Object.values(
    record(success.workspaceResults) ?? {},
  )) {
    const workspace = record(entry);
    if (workspace) shown(workspace);
  }
  if (lines.length > 0) return lines.join("\n");
  const known = record(success.workspaceResults) !== undefined;
  return known ? "No matches found" : brief(success, 2000);
}

function listText(success: Record<string, unknown>): string {
  for (const key of ["content", "output", "listing"]) {
    const found = text(success[key]);
    if (found !== undefined) return found;
  }
  for (const key of ["entries", "files", "children", "items"]) {
    const list = success[key];
    if (!Array.isArray(list)) continue;
    return list
      .map(
        (item) =>
          text(item) ??
          text(record(item)?.name) ??
          text(record(item)?.path) ??
          brief(item),
      )
      .join("\n");
  }
  return brief(success, 2000);
}

function genericText(success: Record<string, unknown>): string {
  for (const key of ["content", "output", "text", "message", "result"]) {
    const found = text(success[key]);
    if (found) return found;
  }
  return brief(success, 4000);
}

function executionMs(result: Record<string, unknown>): number | undefined {
  return (
    count(result.executionTime) ?? count(result.localExecutionTimeMs)
  );
}

function finish(
  value: string,
  keep: "head" | "tail",
  isError: boolean,
  details: Record<string, unknown> = {},
): CapturedToolResult {
  const limited = limitOutput(value, keep);
  return {
    text: limited.text,
    isError,
    details: limited.truncation
      ? { ...details, truncation: limited.truncation }
      : details,
  };
}

/** The result shown when Cursor ended before a tool call reported one. */
export function unfinishedResult(): CapturedToolResult {
  return {
    text: "Cursor ended before this tool call finished.",
    isError: true,
    details: {},
  };
}

/** Pi's row text for the result in a Cursor `completed` tool event. */
export function mapResult(
  cliKey: string,
  payload: CursorToolPayload,
  diff: DiffFunction,
): CapturedToolResult {
  const result = payload.result;
  if (!result) return unfinishedResult();

  const success = record(result.success);
  const failure = result.failure ?? result.error ?? result.rejected;
  const rejected = result.rejected !== undefined && success === undefined;

  if (success !== undefined && failure === undefined) {
    switch (cliKey) {
      case "shellToolCall": {
        const output = shellText(success).trim()
          ? shellText(success)
          : "(no output)";
        const ms = executionMs(success);
        return finish(
          output,
          "tail",
          false,
          ms === undefined ? {} : { cursorElapsedMs: ms },
        );
      }
      case "readToolCall":
        return finish(text(success.content) ?? "", "head", false);
      case "editToolCall":
      case "writeToolCall": {
        const after = text(success.afterFullFileContent);
        const before = text(success.beforeFullFileContent);
        const path =
          text(success.path) ?? text(payload.args?.path) ?? "";
        if (before === undefined) {
          return finish(
            text(success.message) ?? `Wrote ${path}`,
            "head",
            false,
          );
        }
        const changed = diff(before, after ?? "");
        return {
          text: text(success.message) ?? `Edited ${path}`,
          isError: false,
          details: {
            diff: capDiff(changed.diff),
            firstChangedLine: changed.firstChangedLine,
          },
        };
      }
      case "globToolCall": {
        const files = Array.isArray(success.files) ? success.files : [];
        return finish(
          files.length > 0
            ? files.map(filePath).join("\n")
            : "No files found matching pattern",
          "head",
          false,
        );
      }
      case "grepToolCall":
        return finish(grepText(success), "head", false);
      case "lsToolCall":
        return finish(listText(success), "head", false);
      case "deleteToolCall": {
        const path =
          text(success.path) ??
          text(success.deletedFile) ??
          text(payload.args?.path) ??
          "";
        return finish(`Deleted ${path}`, "head", false);
      }
      default:
        return finish(genericText(success), "head", false);
    }
  }

  // A failure, an error or a rejection.
  const reason = failureText(failure ?? success);
  if (cliKey === "shellToolCall") {
    const detail = record(failure) ?? {};
    const output = shellText(detail).trim();
    const exitCode = count(detail.exitCode);
    const signal = text(detail.signal);
    const status = rejected
      ? `Cursor did not run this command: ${reason}`
      : signal
        ? `Command was terminated by ${signal}`
        : exitCode !== undefined
          ? `Command exited with code ${exitCode}`
          : reason;
    const body = output ? `${output}\n\n${status}` : status;
    const ms = executionMs(detail);
    return finish(
      body,
      "tail",
      true,
      ms === undefined ? {} : { cursorElapsedMs: ms },
    );
  }
  return finish(
    rejected ? `Cursor did not run this: ${reason}` : reason,
    "head",
    true,
  );
}

// ---------------------------------------------------------------------------
// Ids and the held results
// ---------------------------------------------------------------------------

/**
 * A Pi tool call id for a Cursor `call_id`. Cursor's contain a newline and an `fc_` suffix, and
 * some providers reject ids with other characters or over 64 of them. `taken` holds the ids
 * already used on the message, so two calls never share one.
 */
export function toolCallId(
  cursorCallId: string | undefined,
  taken: ReadonlySet<string>,
): string {
  const first = (cursorCallId ?? "").split("\n")[0] ?? "";
  const base =
    first.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 56) || "cursor-call";
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

interface HeldResult {
  result: Promise<CapturedToolResult>;
  resolve: (result: CapturedToolResult) => void;
}

/**
 * Results on their way from Cursor to the proxy tools that show them. A call is expected as soon as
 * it is on a message, so a proxy tool that Pi runs before Cursor has finished waits for the result.
 */
export class ToolResultStore {
  private readonly held = new Map<string, HeldResult>();

  constructor(private readonly capacity = 1000) {}

  expect(id: string): HeldResult {
    const existing = this.held.get(id);
    if (existing) return existing;
    let resolve: HeldResult["resolve"] = () => {};
    const result = new Promise<CapturedToolResult>((settle) => {
      resolve = settle;
    });
    const entry = { result, resolve };
    this.held.set(id, entry);
    while (this.held.size > this.capacity) {
      const [oldest, dropped] = this.held.entries().next().value ?? [];
      if (oldest === undefined) break;
      this.held.delete(oldest);
      dropped?.resolve(unfinishedResult());
    }
    return entry;
  }

  set(id: string, result: CapturedToolResult): void {
    this.expect(id).resolve(result);
  }

  /** The result for a call once Cursor has reported it, handed over once; undefined for an unknown call. */
  async take(id: string): Promise<CapturedToolResult | undefined> {
    const entry = this.held.get(id);
    if (!entry) return undefined;
    const result = await entry.result;
    this.held.delete(id);
    return result;
  }

  get size(): number {
    return this.held.size;
  }
}

/** The one store the stream writes and the proxy tools read. */
export const toolResults = new ToolResultStore();

/**
 * Whether a request offers tools, which is what tells a turn of the conversation from
 * a one-off such as the summary Pi asks for when it compacts.
 *
 * Pi 0.86 declares the tools in the transcript, as `toolsAdded` on a system message,
 * and leaves `context.tools` out; older Pi versions pass `context.tools`. A summary
 * has a system message of its own with neither.
 */
export function offersTools(context: {
  tools?: readonly unknown[];
  messages: readonly unknown[];
}): boolean {
  if ((context.tools?.length ?? 0) > 0) return true;
  return context.messages.some((message) => {
    const { role, toolsAdded } = message as {
      role?: unknown;
      toolsAdded?: unknown;
    };
    return (
      role === "system" && Array.isArray(toolsAdded) && toolsAdded.length > 0
    );
  });
}

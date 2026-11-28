// Token usage for a Cursor run, in the shape Pi reads it.
//
// Pi reads `usage` as the size of ONE request: the footer percentage, the
// automatic compaction threshold and the context overflow check all treat
// input + cacheRead + cacheWrite as how full the model's window was. Cursor
// reports something else. One `agent` run is many model calls (one per round of
// tool calls, plus the final answer), and its `result` event sums the tokens of
// all of them: a five-step run on a 24k-token chat reports 129k cache-read tokens.
// Handed to Pi as is, that sum would look like a context overflow on an almost
// empty chat. So the provider reports the average request of the run instead.
//
// The average lags the true size of the context after the run by about half of
// what the run added to it, because the last call is the fullest. A real run that
// doubled the context (24k to 47k with two large tool outputs) averaged 35k. The
// lag cannot build up: the next run starts from the true context, so its average
// includes everything the last one added. It is small next to the 16k that Pi
// keeps in reserve below the window.

/** What Cursor's `result` event reports for a whole run. */
export interface CursorUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Pi's usage fields (without cost), for one request. */
export interface RequestUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** The usage of a `result` event, or undefined when it has none or it is malformed. */
export function parseCursorUsage(value: unknown): CursorUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const usage = {
    inputTokens: count(raw["inputTokens"]),
    outputTokens: count(raw["outputTokens"]),
    cacheReadTokens: count(raw["cacheReadTokens"]),
    cacheWriteTokens: count(raw["cacheWriteTokens"]),
  };
  if (
    usage.inputTokens === undefined ||
    usage.outputTokens === undefined ||
    usage.cacheReadTokens === undefined ||
    usage.cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return usage as CursorUsage;
}

/**
 * Counts the model calls of a run from its tool call events.
 *
 * A model call that asks for tools starts them together (parallel calls all start
 * before any finishes), and the next model call comes only after they finish, so a
 * tool call that starts after one has completed belongs to a new call. The final
 * answer is one more call. Cursor's `model_call_id` cannot be used: it is the
 * same for every call of a run.
 */
export class ModelCallCounter {
  private rounds = 0;
  private newRound = true;

  toolStarted(): void {
    if (this.newRound) {
      this.rounds += 1;
      this.newRound = false;
    }
  }

  toolCompleted(): void {
    this.newRound = true;
  }

  /** Model calls made so far, counting the final answer. */
  get calls(): number {
    return this.rounds + 1;
  }
}

/**
 * Pi's usage for a run: the average request, with the run's output. Everything the
 * run wrote is part of the context after it, so output is the run's total.
 */
export function requestUsage(
  usage: CursorUsage,
  modelCalls: number,
): RequestUsage {
  const calls = Number.isFinite(modelCalls)
    ? Math.max(1, Math.floor(modelCalls))
    : 1;
  const input = Math.round(usage.inputTokens / calls);
  const cacheRead = Math.round(usage.cacheReadTokens / calls);
  const cacheWrite = Math.round(usage.cacheWriteTokens / calls);
  const output = usage.outputTokens;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
  };
}

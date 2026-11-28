import assert from "node:assert/strict";
import test from "node:test";
import {
  ModelCallCounter,
  parseCursorUsage,
  requestUsage,
} from "../cursor-usage.js";

test("usage is read from a result event and malformed usage is ignored", () => {
  assert.deepEqual(
    parseCursorUsage({
      inputTokens: 4,
      outputTokens: 4,
      cacheReadTokens: 8690,
      cacheWriteTokens: 15025,
    }),
    {
      inputTokens: 4,
      outputTokens: 4,
      cacheReadTokens: 8690,
      cacheWriteTokens: 15025,
    },
  );
  assert.equal(parseCursorUsage(undefined), undefined);
  assert.equal(parseCursorUsage(null), undefined);
  assert.equal(parseCursorUsage("lots"), undefined);
  assert.equal(parseCursorUsage({}), undefined);
  // One missing or bad field makes the rest untrustworthy too.
  const whole = {
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 1,
    cacheWriteTokens: 1,
  };
  for (const key of Object.keys(whole)) {
    assert.equal(
      parseCursorUsage({ ...whole, [key]: undefined }),
      undefined,
      key,
    );
    assert.equal(parseCursorUsage({ ...whole, [key]: -1 }), undefined, key);
    assert.equal(parseCursorUsage({ ...whole, [key]: "9" }), undefined, key);
    assert.equal(
      parseCursorUsage({ ...whole, [key]: Number.NaN }),
      undefined,
      key,
    );
  }
});

test("a run with no tool calls is one model call", () => {
  assert.equal(new ModelCallCounter().calls, 1);
});

test("each round of tool calls is another model call and the answer is the last", () => {
  const counter = new ModelCallCounter();
  counter.toolStarted();
  counter.toolCompleted();
  assert.equal(counter.calls, 2);
  counter.toolStarted();
  counter.toolCompleted();
  assert.equal(counter.calls, 3);
});

test("tool calls that start together are one model call", () => {
  const counter = new ModelCallCounter();
  counter.toolStarted();
  counter.toolStarted();
  counter.toolStarted();
  counter.toolCompleted();
  counter.toolCompleted();
  counter.toolCompleted();
  assert.equal(counter.calls, 2);
});

test("a call that starts while another is still running joins its round", () => {
  const counter = new ModelCallCounter();
  counter.toolStarted();
  counter.toolStarted();
  counter.toolCompleted();
  // The second call of the round is still running, then the round ends.
  counter.toolCompleted();
  assert.equal(counter.calls, 2);
});

test("a single call is reported exactly", () => {
  // A real resumed run with no tools: the whole chat was one request.
  assert.deepEqual(
    requestUsage(
      {
        inputTokens: 4,
        outputTokens: 4,
        cacheReadTokens: 47_230,
        cacheWriteTokens: 76,
      },
      1,
    ),
    {
      input: 4,
      output: 4,
      cacheRead: 47_230,
      cacheWrite: 76,
      totalTokens: 47_314,
    },
  );
});

test("a run reports its average call, with all of its output", () => {
  assert.deepEqual(
    requestUsage(
      {
        inputTokens: 8,
        outputTokens: 195,
        cacheReadTokens: 67_684,
        cacheWriteTokens: 38_540,
      },
      3,
    ),
    {
      input: 3,
      output: 195,
      cacheRead: 22_561,
      cacheWrite: 12_847,
      totalTokens: 35_606,
    },
  );
});

test("a long run on a small chat is not mistaken for a context overflow", () => {
  // Measured: five shell calls on a 24k-token chat. Cursor summed six model calls
  // into 128,917 cache-read tokens, more than Haiku's 100k window.
  const window = 100_000;
  const summed = {
    inputTokens: 14,
    outputTokens: 379,
    cacheReadTokens: 128_917,
    cacheWriteTokens: 15_754,
  };
  assert.ok(summed.inputTokens + summed.cacheReadTokens > window);

  const usage = requestUsage(summed, 6);
  // Pi's overflow check reads input + cacheRead.
  assert.ok(usage.input + usage.cacheRead < window);
  assert.ok(usage.totalTokens < 30_000);
});

test("a bad call count is treated as one call", () => {
  const usage = {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 100,
    cacheWriteTokens: 20,
  };
  for (const calls of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(requestUsage(usage, calls).totalTokens, 135, String(calls));
  }
  // A fraction never rounds a call away: 2.9 counts as 2.
  assert.equal(requestUsage(usage, 2.9).cacheRead, 50);
});

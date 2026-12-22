import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import extension from "../index.js";

/**
 * A Cursor CLI that plays the script of its call: event objects are printed, `"gate"` waits for the
 * test to open the gate, and `"fail"` exits with an error.
 */
const agent = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
if (process.argv.includes("models")) {
  console.log("auto - Auto\\ncomposer-2.5 - Composer 2.5");
} else {
  const dir = process.env.ROUNDS_DIR;
  const log = (entry) => appendFileSync(dir + "/log.jsonl", JSON.stringify(entry) + "\\n");
  process.on("SIGTERM", () => { log({ stopped: true }); process.exit(143); });
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  const calls = existsSync(dir + "/log.jsonl")
    ? readFileSync(dir + "/log.jsonl", "utf8").split("\\n").filter((line) => line.includes('"prompt"')).length
    : 0;
  const resume = process.argv.indexOf("--resume");
  log({ prompt, resume: resume === -1 ? null : process.argv[resume + 1] });
  for (const step of JSON.parse(readFileSync(dir + "/scripts.json", "utf8"))[calls]) {
    if (step === "gate") {
      while (!existsSync(dir + "/gate")) await new Promise((resolve) => setTimeout(resolve, 10));
    } else if (step === "fail") {
      process.stderr.write("boom");
      process.exit(1);
    } else console.log(JSON.stringify({ session_id: "chat-" + (calls + 1), ...step }));
  }
  process.exit(0);
}
`;

const say = (text: string) => ({
  type: "assistant",
  timestamp_ms: 1,
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const started = (id: string) => ({
  type: "tool_call",
  subtype: "started",
  call_id: id,
  tool_call: { shellToolCall: { args: { command: id } } },
});
const completed = (id: string) => ({
  type: "tool_call",
  subtype: "completed",
  call_id: id,
  tool_call: {
    shellToolCall: {
      args: { command: id },
      result: { success: { exitCode: 0, stdout: `${id} output`, stderr: "" } },
    },
  },
});
const user = (content: string) => ({ role: "user", content });

type Handler = (event: unknown, ctx: unknown) => unknown;
type Message = Record<string, unknown>;

interface Harness {
  ask: (messages: Message[], signal?: AbortSignal) => Promise<AssistantMessage>;
  runTool: (id: string) => Promise<{ text: string; terminate?: boolean }>;
  emit: (name: string, event?: unknown, provider?: string) => Promise<unknown>;
  sent: Array<{ content: unknown; options: unknown }>;
  openGate: () => Promise<void>;
  log: () => Promise<
    Array<{ prompt?: string; resume?: string | null; stopped?: boolean }>
  >;
  untilStopped: () => Promise<void>;
}

/** Load the extension over the scripted CLI, run `body`, and put the environment back. */
async function withCursor(
  scripts: unknown[][],
  body: (harness: Harness) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-cursor-rounds-"));
  await writeFile(join(dir, "agent.mjs"), agent);
  await chmod(join(dir, "agent.mjs"), 0o755);
  await writeFile(join(dir, "scripts.json"), JSON.stringify(scripts));
  const env: Record<string, string> = {
    CURSOR_AGENT_DISCOVERY_TIMEOUT_MS: "120000",
    CURSOR_AGENT_PATH: join(dir, "agent.mjs"),
    ROUNDS_DIR: dir,
  };
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);

  let provider: ProviderConfig | undefined;
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<
    string,
    { execute: (id: string) => Promise<unknown> }
  >();
  const sent: Harness["sent"] = [];
  await extension({
    registerProvider: (_name: string, config: ProviderConfig) => {
      provider = config;
    },
    registerCommand: () => {},
    registerTool: (tool: {
      name: string;
      execute: (id: string) => Promise<unknown>;
    }) => tools.set(tool.name, tool),
    getActiveTools: () => [],
    setActiveTools: () => {},
    appendEntry: () => {},
    sendUserMessage: (content: unknown, options: unknown) =>
      sent.push({ content, options }),
    on: (name: string, handler: Handler) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
  } as unknown as ExtensionAPI);
  const streamSimple = provider?.streamSimple;
  assert.ok(streamSimple);

  const log: Harness["log"] = async () =>
    (await readFile(join(dir, "log.jsonl"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const harness: Harness = {
    ask: (messages, signal) =>
      streamSimple(
        { api: "cursor-cli", provider: "cursor", id: "auto" } as Parameters<
          typeof streamSimple
        >[0],
        {
          tools: [{ name: "cursor_bash", description: "", parameters: {} }],
          messages,
        } as unknown as Parameters<typeof streamSimple>[1],
        { signal },
      ).result(),
    async runTool(id) {
      const result = (await tools.get("cursor_bash")?.execute(id)) as {
        content: Array<{ text: string }>;
        terminate?: boolean;
      };
      return { text: result.content[0].text, terminate: result.terminate };
    },
    async emit(name, event = {}, active = "cursor") {
      let result: unknown;
      for (const handler of handlers.get(name) ?? [])
        result =
          (await handler(event, { model: { provider: active } })) ?? result;
      return result;
    },
    sent,
    openGate: () => writeFile(join(dir, "gate"), ""),
    log,
    async untilStopped() {
      const deadline = Date.now() + 20_000;
      while (!(await log()).some((entry) => entry.stopped)) {
        assert.ok(Date.now() < deadline, "Cursor was never stopped");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
  try {
    await body(harness);
  } finally {
    await harness.openGate();
    await harness.emit("session_shutdown");
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

const texts = (message: AssistantMessage) =>
  message.content.flatMap((block) =>
    block.type === "text" ? [block.text] : [],
  );
const toolResult = (id: string) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "cursor_bash",
  content: [{ type: "text", text: `${id} output` }],
});
const asMessage = (message: AssistantMessage) => message as unknown as Message;

/** A run that stands still after its first round. */
const heldRun = [
  say("Looking."),
  started("one"),
  completed("one"),
  "gate",
  say("All done."),
];

test("a round ends its message while Cursor is still running, and one process serves the whole run", async () => {
  await withCursor([heldRun], async ({ ask, runTool, openGate, log }) => {
    const first = await ask([user("go")]);
    assert.equal(first.stopReason, "toolUse");
    assert.deepEqual(texts(first), ["Looking."]);
    assert.deepEqual(await runTool("one"), {
      text: "one output",
      terminate: false,
    });

    await openGate();
    const last = await ask([user("go"), asMessage(first), toolResult("one")]);
    assert.equal(last.stopReason, "stop");
    assert.deepEqual(texts(last), ["All done."]);
    assert.equal((await log()).length, 1);
  });
});

test("a proxy tool waits for a parallel call that is still running", async () => {
  const script = [
    started("one"),
    started("two"),
    completed("one"),
    "gate",
    completed("two"),
    say("Done."),
  ];
  await withCursor([script], async ({ ask, runTool, openGate }) => {
    const round = await ask([user("go")]);
    assert.equal(round.content.length, 2);
    assert.equal((await runTool("one")).text, "one output");
    let settled = false;
    const two = runTool("two").finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(settled, false);
    await openGate();
    assert.equal((await two).text, "two output");
  });
});

test("every message queued since the last answer reaches a resumed chat", async () => {
  await withCursor([[say("Hi.")], [say("Both.")]], async ({ ask, log }) => {
    const first = await ask([user("hello")]);
    await ask([user("hello"), asMessage(first), user("one"), user("two")]);
    assert.deepEqual((await log())[1], {
      prompt: "one\n\ntwo",
      resume: "chat-1",
    });
  });
});

test("a message that enters the transcript during a run is sent to Cursor after it", async () => {
  await withCursor(
    [heldRun, [say("And that.")]],
    async ({ ask, openGate, log }) => {
      const first = await ask([user("go")]);
      await openGate();
      const last = await ask([
        user("go"),
        asMessage(first),
        toolResult("one"),
        user("also this"),
      ]);
      assert.deepEqual(texts(last), ["All done.", "And that."]);
      assert.deepEqual((await log())[1], {
        prompt: "also this",
        resume: "chat-1",
      });
    },
  );
});

test("a run that fails part way is retried with its request and the steps it took", async () => {
  await withCursor(
    [
      [say("Hi.")],
      [started("one"), completed("one"), "fail"],
      [say("Finished.")],
    ],
    async ({ ask, log }) => {
      const history = [user("hello"), asMessage(await ask([user("hello")]))];
      const round = await ask([...history, user("go")]);
      const soFar = [
        ...history,
        user("go"),
        asMessage(round),
        toolResult("one"),
      ];
      const failed = await ask(soFar);
      assert.equal(failed.stopReason, "error");
      assert.equal(failed.errorMessage, "boom");

      // Pi drops the failed message and asks again.
      assert.deepEqual(texts(await ask(soFar)), ["Finished."]);
      const retry = (await log())[2];
      assert.equal(retry.resume, "chat-1");
      assert.match(retry.prompt ?? "", /^\[User\]\ngo\n/);
      assert.match(retry.prompt ?? "", /one output/);
      assert.doesNotMatch(retry.prompt ?? "", /hello/);
    },
  );
});

test("a chat that Pi compacted during the run is not resumed afterwards", async () => {
  await withCursor(
    [heldRun, [say("Fresh.")]],
    async ({ ask, emit, openGate, log }) => {
      const first = await ask([user("go")]);
      await emit("session_compact");
      await openGate();
      const last = await ask([
        user("summary"),
        asMessage(first),
        toolResult("one"),
      ]);
      assert.deepEqual(texts(last), ["All done."]);
      await ask([user("summary"), asMessage(last), user("next")]);
      const second = (await log())[1];
      assert.equal(second.resume, null);
      assert.match(second.prompt ?? "", /summary/);
    },
  );
});

test("Cursor stops when the loop ends or another provider takes over between rounds", async () => {
  for (const [name, provider] of [
    ["agent_end", "cursor"],
    ["turn_end", "anthropic"],
    ["session_shutdown", "cursor"],
  ]) {
    await withCursor([heldRun], async ({ ask, emit, untilStopped }) => {
      await ask([user("go")]);
      await emit(name, {}, provider);
      await untilStopped();
    });
  }
});

test("a turn that ends with Cursor still selected leaves the run going", async () => {
  await withCursor([heldRun], async ({ ask, emit, openGate }) => {
    const first = await ask([user("go")]);
    await emit("turn_end");
    await openGate();
    const last = await ask([user("go"), asMessage(first), toolResult("one")]);
    assert.deepEqual(texts(last), ["All done."]);
  });
});

test("an abort between rounds frees the waiting tools, stops Cursor and starts nothing new", async () => {
  const script = [started("one"), started("two"), completed("one"), "gate"];
  await withCursor(
    [script, [say("Next.")]],
    async ({ ask, runTool, log, untilStopped }) => {
      const abort = new AbortController();
      const first = await ask([user("go")], abort.signal);
      const waiting = runTool("two");
      abort.abort();
      assert.match((await waiting).text, /ended before this tool call/);
      const soFar = [user("go"), asMessage(first), toolResult("one")];
      const aborted = await ask(soFar, abort.signal);
      assert.equal(aborted.stopReason, "aborted");
      await untilStopped();
      const again = await ask(soFar, abort.signal);
      assert.equal(again.stopReason, "aborted");
      assert.equal((await log()).filter((entry) => entry.prompt).length, 1);

      const next = await ask([...soFar, user("next")]);
      assert.deepEqual(texts(next), ["Next."]);
    },
  );
});

test("text typed during a Cursor run waits for the run as a follow-up", async () => {
  await withCursor([], async ({ emit, sent }) => {
    const image = { type: "image", mimeType: "image/png", data: "AA==" };
    const steer = {
      text: "/skill:look now",
      images: [image],
      source: "interactive",
      streamingBehavior: "steer",
    };
    assert.deepEqual(await emit("input", steer), { action: "handled" });
    assert.deepEqual(sent, [
      {
        content: [{ type: "text", text: "/skill:look now" }, image],
        options: { deliverAs: "followUp", expandPromptTemplates: true },
      },
    ]);
    for (const [event, provider] of [
      [steer, "anthropic"],
      [{ ...steer, streamingBehavior: "followUp" }, "cursor"],
      [{ ...steer, streamingBehavior: undefined }, "cursor"],
    ] as const) {
      assert.deepEqual(await emit("input", event, provider), {
        action: "continue",
      });
    }
    assert.equal(sent.length, 1);
  });
});

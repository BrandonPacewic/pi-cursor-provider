import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  AssistantMessage,
  AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { piDiff } from "../cursor-tool-rows.js";
import {
  CURSOR_TOOL_NAMES,
  type CursorToolPayload,
  limitOutput,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  mapCall,
  mapResult,
  offersTools,
  ToolResultStore,
  toolCallId,
  toolKey,
} from "../cursor-tools.js";
import extension from "../index.js";

const FIXTURES = join(import.meta.dirname, "..", "..", "test", "fixtures");

async function fixture(name: string): Promise<string> {
  return readFile(join(FIXTURES, name), "utf8");
}

const agent = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
if (process.argv.includes("models")) {
  console.log("auto - Auto");
} else {
  let prompt = "";
  process.stdin.on("data", (chunk) => { prompt += chunk; });
  process.stdin.on("end", () => {
    writeFileSync(process.env.PROMPT_FILE, prompt);
    process.stdout.write(readFileSync(process.env.EVENTS_FILE, "utf8"));
  });
}
`;

type ToolDefinition = {
  name: string;
  parameters: unknown;
  renderCall?: unknown;
  renderResult?: unknown;
  execute: (
    toolCallId: string,
    params: unknown,
  ) => Promise<{
    content: Array<{ type: string; text: string }>;
    details?: Record<string, unknown>;
    terminate?: boolean;
  }>;
};

type Handler = (event: unknown, ctx: unknown) => unknown;

interface ReplayContext {
  tools?: unknown[];
  messages: unknown[];
}

interface Replay {
  events: AssistantMessageEvent[];
  /** The run's messages, one per round and the answer. */
  messages: AssistantMessage[];
  /** All of the messages' blocks, in order, with the last message's other fields. */
  message: AssistantMessage;
  /** What Pi got from running each tool call, in order. */
  results: Awaited<ReturnType<ToolDefinition["execute"]>>[];
  prompt: string;
  tools: Map<string, ToolDefinition>;
  handlers: Map<string, Handler[]>;
  activeTools: string[];
}

let pending = Promise.resolve();

const offeredTools = [
  { name: "cursor_bash", description: "Run a shell command", parameters: {} },
];

/** Run the provider against a fake Cursor CLI that prints `eventLines`, and collect what Pi gets. */
function replay(
  eventLines: string,
  context: ReplayContext = { messages: [{ role: "user", content: "go" }] },
): Promise<Replay> {
  const result = pending.then(() => replayUnsafe(eventLines, context));
  pending = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function replayUnsafe(
  eventLines: string,
  context: ReplayContext,
): Promise<Replay> {
  const dir = await mkdtemp(join(tmpdir(), "pi-cursor-tool-rows-"));
  const agentPath = join(dir, "agent.mjs");
  await writeFile(agentPath, agent);
  await chmod(agentPath, 0o755);
  await writeFile(join(dir, "events.jsonl"), eventLines);

  const keys = [
    "CURSOR_AGENT_DISCOVERY_TIMEOUT_MS",
    "CURSOR_AGENT_PATH",
    "EVENTS_FILE",
    "PROMPT_FILE",
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    CURSOR_AGENT_DISCOVERY_TIMEOUT_MS: "120000",
    CURSOR_AGENT_PATH: agentPath,
    EVENTS_FILE: join(dir, "events.jsonl"),
    PROMPT_FILE: join(dir, "prompt.txt"),
  });

  try {
    let provider: ProviderConfig | undefined;
    const tools = new Map<string, ToolDefinition>();
    const handlers = new Map<string, Handler[]>();
    const state = { activeTools: ["read", "bash", "edit", "write"] };
    await extension({
      registerProvider: (_name: string, config: ProviderConfig) => {
        provider = config;
      },
      registerCommand: () => {},
      registerTool: (tool: ToolDefinition) => {
        tools.set(tool.name, tool);
      },
      getActiveTools: () => state.activeTools,
      setActiveTools: (names: string[]) => {
        state.activeTools = names;
      },
      on: (name: string, handler: Handler) => {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      },
    } as unknown as ExtensionAPI);
    assert.ok(provider?.streamSimple);

    const model = {
      api: "cursor-cli",
      provider: "cursor",
      id: "auto",
    } as Parameters<typeof provider.streamSimple>[0];
    const events: AssistantMessageEvent[] = [];
    const messages: AssistantMessage[] = [];
    const results: Replay["results"] = [];
    const transcript = [...context.messages];
    // What Pi's agent loop does: run a message's tools, then ask for the next message.
    for (;;) {
      const stream = provider.streamSimple(
        model,
        {
          tools: offeredTools,
          ...context,
          messages: transcript,
        } as unknown as Parameters<typeof provider.streamSimple>[1],
        undefined,
      );
      for await (const event of stream) events.push(event);
      const reply = await stream.result();
      messages.push(reply);
      transcript.push(reply);
      if (reply.stopReason !== "toolUse") break;
      const round = await Promise.all(
        toolCalls(reply).map(async (call) => {
          const result = await tools
            .get(call.name)
            ?.execute(call.id, call.arguments);
          assert.ok(result, `no proxy tool ${call.name}`);
          return { call, result };
        }),
      );
      for (const { call, result } of round) {
        results.push(result);
        transcript.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
        });
      }
      if (round.every(({ result }) => result.terminate)) break;
    }
    const last = messages.at(-1);
    assert.ok(last);
    const message = {
      ...last,
      content: messages.flatMap((reply) => reply.content),
    };
    const prompt = await readFile(join(dir, "prompt.txt"), "utf8");
    return {
      events,
      messages,
      message,
      results,
      prompt,
      tools,
      handlers,
      get activeTools() {
        return state.activeTools;
      },
    } as Replay;
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function toolCalls(message: AssistantMessage) {
  return message.content.flatMap((block) =>
    block.type === "toolCall" ? [block] : [],
  );
}

async function execute(run: Replay, id: string) {
  const index = toolCalls(run.message).findIndex((block) => block.id === id);
  const call = toolCalls(run.message)[index];
  const result = run.results[index];
  assert.ok(call && result, `no tool call ${id}`);
  // What Pi does with the result: let handlers adjust it.
  let isError = false;
  for (const handler of run.handlers.get("tool_result") ?? []) {
    const patch = (await handler(
      { toolName: call.name, toolCallId: id, details: result.details },
      undefined,
    )) as { isError?: boolean } | undefined;
    if (patch?.isError !== undefined) isError = patch.isError;
  }
  return { ...result, isError, name: call.name };
}

// ---------------------------------------------------------------------------
// The stream, against real Cursor events
// ---------------------------------------------------------------------------

test("a real Cursor run becomes native tool call blocks in order", async () => {
  const run = await replay(await fixture("cursor-tools-sequence.jsonl"));

  assert.equal(run.message.stopReason, "stop");
  assert.equal(run.events.at(-1)?.type, "done");
  assert.deepEqual(
    toolCalls(run.message).map((call) => call.name),
    [
      "cursor_bash", // ls -la
      "cursor_find", // glob *.txt
      "cursor_grep", // grep needle
      "cursor_write", // create created.txt
      "cursor_edit", // change created.txt
      "cursor_bash", // rm
      "cursor_find", // glob created.txt
      "cursor_delete", // delete
    ],
  );

  // Cursor's internal tool discovery is not a row.
  assert.ok(
    !JSON.stringify(run.message).includes("getMcpTools"),
    "getMcpToolsToolCall leaked into the message",
  );

  // Thinking arrives as thinking, answer text as text, and the final answer comes last.
  const types = run.message.content.map((block) => block.type);
  assert.equal(types[0], "thinking");
  const last = run.message.content.at(-1);
  assert.equal(last?.type, "text");
  assert.match(
    (last as { text: string }).text,
    /^All six steps are done: the workspace has/,
  );
  const thinking = run.message.content[0] as { thinking: string };
  assert.match(thinking.thinking, /^The user wants me to perform 6 steps/);

  // Ids are safe for any provider and unique.
  const ids = toolCalls(run.message).map((call) => call.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{1,64}$/);
});

test("each round of a run is a message of its own, with nothing after its tool calls", async () => {
  const sequence = await replay(await fixture("cursor-tools-sequence.jsonl"));
  const shapes = (run: Replay) =>
    run.messages.map((message) =>
      message.content.map((block) => block.type).join(" "),
    );
  assert.deepEqual(shapes(sequence), [
    "thinking text toolCall",
    ...Array(6).fill("thinking toolCall"),
    // The hidden tool discovery between these two thoughts is not a row.
    "thinking thinking toolCall",
    "thinking text",
  ]);
  assert.equal(sequence.messages.length, 9);
  assert.deepEqual(
    sequence.messages.map((message) => message.stopReason),
    [...Array(8).fill("toolUse"), "stop"],
  );

  const parallel = await replay(await fixture("cursor-tools-parallel.jsonl"));
  assert.deepEqual(shapes(parallel), [
    "thinking toolCall toolCall toolCall",
    "thinking text",
  ]);
});

test("only the last message of a run carries its usage", async () => {
  const run = await replay(await fixture("cursor-usage-two-rounds.jsonl"));
  const totals = run.messages.map((message) => message.usage.totalTokens);
  assert.deepEqual(totals, [...Array(totals.length - 1).fill(0), 35_606]);
});

test("the stream announces each tool call with start, delta and end events", async () => {
  const run = await replay(await fixture("cursor-tools-parallel.jsonl"));
  const kinds = run.events.map((event) => event.type);
  for (const kind of ["toolcall_start", "toolcall_delta", "toolcall_end"]) {
    assert.equal(kinds.filter((k) => k === kind).length, 3, kind);
  }
  const end = run.events.find((event) => event.type === "toolcall_end");
  assert.equal(
    end?.type === "toolcall_end" && end.toolCall.name,
    "cursor_bash",
  );
});

test("proxy tools hand back what Cursor reported and let the run go on", async () => {
  const run = await replay(await fixture("cursor-tools-sequence.jsonl"));
  const calls = toolCalls(run.message);

  const ls = await execute(run, calls[0].id);
  assert.equal(ls.terminate, false);
  assert.equal(ls.isError, false);
  assert.match(ls.content[0].text, /notes\.txt/);
  assert.equal(typeof ls.details?.cursorElapsedMs, "number");

  const grep = await execute(run, calls[2].id);
  assert.equal(grep.content[0].text, "notes.txt:2: beta needle");

  const glob = await execute(run, calls[1].id);
  assert.deepEqual(glob.content[0].text.split("\n").sort(), [
    "notes.txt",
    "sub/a.txt",
  ]);

  const write = await execute(run, calls[3].id);
  assert.equal(write.name, "cursor_write");
  assert.deepEqual(calls[3].arguments, {
    path: "/work/created.txt",
    content: "hello",
  });

  const edit = await execute(run, calls[4].id);
  assert.equal(edit.name, "cursor_edit");
  assert.deepEqual(calls[4].arguments, { path: "/work/created.txt" });
  const diff = String(edit.details?.diff);
  assert.match(diff, /^-1 hello$/m);
  assert.match(diff, /^\+1 goodbye$/m);

  const del = await execute(run, calls[7].id);
  assert.match(del.content[0].text, /^Deleted \/work\/created\.txt$/);

  // Each result is handed over once.
  const again = await run.tools.get(ls.name)?.execute(calls[0].id, {});
  assert.match(again?.content[0].text ?? "", /no result/);
});

test("calls that run in parallel and fail are matched by call id", async () => {
  const run = await replay(await fixture("cursor-tools-parallel.jsonl"));
  const [ok, failed, read] = toolCalls(run.message);

  const first = await execute(run, ok.id);
  assert.equal(first.content[0].text, "hello-from-shell\n");
  assert.equal(first.isError, false);

  const second = await execute(run, failed.id);
  assert.equal(second.isError, true, "a failed command is shown as an error");
  assert.match(second.content[0].text, /No such file or directory/);
  assert.match(second.content[0].text, /Command exited with code 1/);

  const third = await execute(run, read.id);
  assert.equal(third.content[0].text, "note: the answer is 42\n");
  assert.equal(third.isError, false);
});

test("a tool call that never finishes still gets a result", async () => {
  const lines = [
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Working." }],
      },
      timestamp_ms: 1,
    },
    {
      type: "tool_call",
      subtype: "started",
      call_id: "call-x\nfc_1_0",
      tool_call: {
        shellToolCall: { args: { command: "sleep 99" } },
        toolCallId: "call-x\nfc_1_0",
      },
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");
  const run = await replay(`${lines}\n`);
  const [call] = toolCalls(run.message);
  assert.equal(call.name, "cursor_bash");
  const result = await execute(run, call.id);
  assert.equal(result.isError, true);
  assert.match(
    result.content[0].text,
    /Cursor ended before this tool call finished/,
  );
});

test("a run of only tool calls is a result, not an error", async () => {
  const lines = [
    {
      type: "tool_call",
      subtype: "started",
      call_id: "c1",
      tool_call: { shellToolCall: { args: { command: "true" } } },
    },
    {
      type: "tool_call",
      subtype: "completed",
      call_id: "c1",
      tool_call: {
        shellToolCall: {
          args: { command: "true" },
          result: { success: { exitCode: 0, stdout: "", stderr: "" } },
        },
      },
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");
  const run = await replay(`${lines}\n`);
  assert.deepEqual(
    run.messages.map((message) => message.stopReason),
    ["toolUse", "stop"],
  );
  const [call] = toolCalls(run.message);
  assert.equal((await execute(run, call.id)).content[0].text, "(no output)");
});

test("a tool call without a held result terminates with an error", async () => {
  const run = await replay(await fixture("cursor-tools-parallel.jsonl"));
  const tool = run.tools.get("cursor_bash");
  assert.ok(tool);
  const result = await tool.execute("nobody-holds-this", { command: "x" });
  assert.equal(result.terminate, true);
  assert.equal(result.details?.cursorFailed, true);
  assert.match(result.content[0].text, /no result/);
});

// ---------------------------------------------------------------------------
// Registration and gating
// ---------------------------------------------------------------------------

test("every proxy tool is registered and accepts any arguments", async () => {
  const run = await replay(await fixture("cursor-tools-parallel.jsonl"));
  assert.deepEqual([...run.tools.keys()].sort(), [...CURSOR_TOOL_NAMES].sort());
  for (const tool of run.tools.values()) {
    assert.equal(typeof tool.renderCall, "function", tool.name);
    assert.equal(typeof tool.renderResult, "function", tool.name);
    const schema = tool.parameters as { additionalProperties?: boolean };
    assert.equal(schema.additionalProperties, true, tool.name);
  }
});

test("proxy tools are active only while a Cursor model is selected", async () => {
  const run = await replay(await fixture("cursor-tools-parallel.jsonl"));
  const session = {
    hasUI: false,
    cwd: "/work",
    sessionManager: { getSessionId: () => "session", getEntries: () => [] },
  };
  const fire = async (name: string, event: unknown, ctx: object) => {
    for (const handler of run.handlers.get(name) ?? [])
      await handler(event, { ...session, ...ctx });
  };
  const named = (names: readonly string[]) => [...names].sort();

  await fire("session_start", {}, { model: { provider: "cursor" } });
  assert.deepEqual(
    named(run.activeTools),
    named(["read", "bash", "edit", "write", ...CURSOR_TOOL_NAMES]),
  );

  await fire("model_select", { model: { provider: "anthropic" } }, {});
  assert.deepEqual(
    named(run.activeTools),
    named(["read", "bash", "edit", "write"]),
  );

  await fire("model_select", { model: { provider: "cursor" } }, {});
  await fire("model_select", { model: { provider: "cursor" } }, {});
  assert.equal(
    run.activeTools.length,
    4 + CURSOR_TOOL_NAMES.length,
    "no duplicates",
  );
});

// ---------------------------------------------------------------------------
// Replaying a transcript to Cursor
// ---------------------------------------------------------------------------

test("a replayed transcript keeps tool calls and cuts Cursor's own long output", async () => {
  const long = "x".repeat(5000);
  const run = await replay(
    await fixture("cursor-usage-after-two-rounds.jsonl"),
    {
      messages: [
        { role: "user", content: "first" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Looking." },
            {
              type: "toolCall",
              id: "a",
              name: "cursor_bash",
              arguments: { command: "ls" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "a",
          toolName: "cursor_bash",
          content: [{ type: "text", text: long }],
        },
        {
          role: "toolResult",
          toolCallId: "b",
          toolName: "bash",
          content: [{ type: "text", text: long }],
        },
        { role: "user", content: "second" },
      ],
    },
  );
  assert.match(run.prompt, /\[Tool call: cursor_bash \{"command":"ls"\}\]/);
  assert.equal(run.prompt.split("[output cut]").length - 1, 1);
  assert.ok(run.prompt.includes(long), "output of Pi's own tools is not cut");
});

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

const noDiff = () => ({ diff: "" });

test("toolKey finds the payload among its sibling keys", () => {
  assert.equal(
    toolKey({
      hookAdditionalContexts: [],
      toolCallId: "x",
      startedAtMs: "1",
      shellToolCall: { args: {} },
    }),
    "shellToolCall",
  );
  assert.equal(
    toolKey({ function: { name: "f" }, toolCallId: "x" }),
    "function",
  );
  assert.equal(toolKey({ toolCallId: "x" }), undefined);
});

test("toolCallId cleans Cursor's ids and never repeats one", () => {
  const taken = new Set<string>();
  const first = toolCallId("call-1-composer_call_abc\nfc_9_0", taken);
  assert.equal(first, "call-1-composer_call_abc");
  taken.add(first);
  assert.equal(
    toolCallId("call-1-composer_call_abc\nfc_9_1", taken),
    "call-1-composer_call_abc-2",
  );
  assert.match(toolCallId("a b/c:d", new Set()), /^a_b_c_d$/);
  assert.equal(toolCallId("y".repeat(200), new Set()).length, 56);
  assert.equal(toolCallId(undefined, new Set()), "cursor-call");
});

test("mapCall shapes arguments for Pi's own renderers", () => {
  assert.deepEqual(
    mapCall("shellToolCall", {
      args: { command: "ls", timeout: 30000, workingDirectory: "" },
    }),
    { name: "cursor_bash", args: { command: "ls" } },
  );
  assert.deepEqual(
    mapCall("readToolCall", { args: { path: "/a", offset: 3, limit: 10 } }),
    { name: "cursor_read", args: { path: "/a", offset: 3, limit: 10 } },
  );
  assert.deepEqual(
    mapCall("readToolCall", { args: { path: "/a", offset: "3" } }),
    { name: "cursor_read", args: { path: "/a" } },
  );
  assert.deepEqual(
    mapCall("globToolCall", {
      args: { globPattern: "*.ts", targetDirectory: "/d" },
    }),
    { name: "cursor_find", args: { pattern: "*.ts", path: "/d" } },
  );
  assert.deepEqual(
    mapCall("grepToolCall", {
      args: { pattern: "x", path: "/d", glob: "*.ts", outputMode: "content" },
    }),
    { name: "cursor_grep", args: { pattern: "x", path: "/d", glob: "*.ts" } },
  );
  assert.deepEqual(mapCall("lsToolCall", { args: {} }), {
    name: "cursor_ls",
    args: {},
  });
  assert.deepEqual(mapCall("deleteToolCall", { args: { path: "/a" } }), {
    name: "cursor_delete",
    args: { path: "/a" },
  });
});

test("an unknown Cursor tool becomes a generic row with a summary", () => {
  assert.deepEqual(
    mapCall("webFetchToolCall", { args: { url: "https://example.com/a" } }),
    {
      name: "cursor_tool",
      args: { tool: "WebFetch", summary: "https://example.com/a" },
    },
  );
  assert.deepEqual(
    mapCall("function", {
      name: "mcp_search",
      arguments: '{"query":"needle"}',
    }),
    { name: "cursor_tool", args: { tool: "mcp_search", summary: "needle" } },
  );
  assert.deepEqual(
    mapCall("function", { name: "broken", arguments: "{not json" }),
    { name: "cursor_tool", args: { tool: "broken", summary: "{not json" } },
  );
  assert.equal(
    mapCall("somethingNewToolCall", { args: {} }).args.tool,
    "somethingNew",
  );
});

test("a created file is a write row and a changed file an edit row", () => {
  const created: CursorToolPayload = {
    args: { path: "/f", streamContent: "hello" },
    result: { success: { path: "/f", afterFullFileContent: "hello" } },
  };
  assert.deepEqual(mapCall("editToolCall", created), {
    name: "cursor_write",
    args: { path: "/f", content: "hello" },
  });
  const changed: CursorToolPayload = {
    args: { path: "/f", streamContent: "bye" },
    result: {
      success: {
        path: "/f",
        beforeFullFileContent: "hello",
        afterFullFileContent: "bye",
      },
    },
  };
  assert.deepEqual(mapCall("editToolCall", changed), {
    name: "cursor_edit",
    args: { path: "/f" },
  });
  const failed: CursorToolPayload = {
    args: { path: "/f" },
    result: { error: { message: "no such file" } },
  };
  assert.equal(mapCall("editToolCall", failed).name, "cursor_edit");
});

test("edit results carry a diff in Pi's format", () => {
  const result = mapResult(
    "editToolCall",
    {
      args: { path: "/f" },
      result: {
        success: {
          path: "/f",
          beforeFullFileContent: "a\nb\n",
          afterFullFileContent: "a\nc\n",
          message: "updated",
        },
      },
    },
    piDiff,
  );
  assert.equal(result.isError, false);
  assert.match(String(result.details.diff), /^-2 b$/m);
  assert.match(String(result.details.diff), /^\+2 c$/m);
  assert.equal(result.details.firstChangedLine, 2);
});

test("a very long diff is cut", () => {
  const before = Array.from({ length: 500 }, (_, i) => `old ${i}`).join("\n");
  const after = Array.from({ length: 500 }, (_, i) => `new ${i}`).join("\n");
  const result = mapResult(
    "editToolCall",
    {
      args: { path: "/f" },
      result: {
        success: {
          path: "/f",
          beforeFullFileContent: before,
          afterFullFileContent: after,
        },
      },
    },
    piDiff,
  );
  const lines = String(result.details.diff).split("\n");
  assert.equal(lines.length, 201);
  assert.match(lines.at(-1) ?? "", /more diff lines$/);
});

test("results for failures, rejections and missing results", () => {
  const shellFailure = mapResult(
    "shellToolCall",
    {
      result: {
        failure: { exitCode: 2, stdout: "out\n", stderr: "err\n", signal: "" },
      },
    },
    noDiff,
  );
  assert.equal(shellFailure.isError, true);
  assert.equal(shellFailure.text, "out\nerr\n\nCommand exited with code 2");

  const killed = mapResult(
    "shellToolCall",
    {
      result: {
        failure: { exitCode: 143, stdout: "", stderr: "", signal: "SIGTERM" },
      },
    },
    noDiff,
  );
  assert.equal(killed.text, "Command was terminated by SIGTERM");

  const rejected = mapResult(
    "shellToolCall",
    {
      result: {
        rejected: { command: "rm -rf /", reason: "blocked by policy" },
      },
    },
    noDiff,
  );
  assert.equal(rejected.isError, true);
  assert.equal(
    rejected.text,
    "Cursor did not run this command: blocked by policy",
  );

  const readError = mapResult(
    "readToolCall",
    { result: { error: { message: "ENOENT: no such file" } } },
    noDiff,
  );
  assert.deepEqual(
    [readError.isError, readError.text],
    [true, "ENOENT: no such file"],
  );

  const unfinished = mapResult("readToolCall", {}, noDiff);
  assert.equal(unfinished.isError, true);
});

test("grep, glob and ls results read like Pi's own", () => {
  const grep = mapResult(
    "grepToolCall",
    {
      result: {
        success: {
          workspaceResults: {
            "/w": {
              content: {
                matches: [
                  {
                    file: "./a.ts",
                    matches: [
                      {
                        lineNumber: 3,
                        content: "needle here",
                        isContextLine: false,
                      },
                      { lineNumber: 4, content: "next", isContextLine: true },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    },
    noDiff,
  );
  assert.equal(grep.text, "a.ts:3: needle here\na.ts-4- next");

  const none = mapResult(
    "grepToolCall",
    {
      result: {
        success: { workspaceResults: { "/w": { content: { matches: [] } } } },
      },
    },
    noDiff,
  );
  assert.equal(none.text, "No matches found");

  const noFiles = mapResult(
    "globToolCall",
    { result: { success: { files: [] } } },
    noDiff,
  );
  assert.equal(noFiles.text, "No files found matching pattern");

  const listing = mapResult(
    "lsToolCall",
    { result: { success: { entries: ["a", { name: "b" }] } } },
    noDiff,
  );
  assert.equal(listing.text, "a\nb");
  const shape = mapResult(
    "lsToolCall",
    { result: { success: { weird: 1 } } },
    noDiff,
  );
  assert.equal(
    shape.text,
    '{"weird":1}',
    "an unknown shape is shown, not hidden",
  );
});

test("output over Pi's limits is cut from the end Pi would keep", () => {
  const lines = Array.from(
    { length: MAX_OUTPUT_LINES + 50 },
    (_, i) => `line ${i}`,
  );
  const head = limitOutput(lines.join("\n"), "head");
  assert.equal(head.text.split("\n")[0], "line 0");
  assert.equal(head.text.split("\n").length, MAX_OUTPUT_LINES);
  assert.equal(head.truncation?.truncatedBy, "lines");
  assert.equal(head.truncation?.totalLines, MAX_OUTPUT_LINES + 50);

  const tail = limitOutput(lines.join("\n"), "tail");
  assert.equal(tail.text.split("\n").at(-1), `line ${MAX_OUTPUT_LINES + 49}`);

  const wide = limitOutput("y".repeat(MAX_OUTPUT_BYTES * 2), "head");
  assert.equal(wide.truncation?.truncatedBy, "bytes");
  assert.ok(Buffer.byteLength(wide.text) <= MAX_OUTPUT_BYTES);

  assert.equal(limitOutput("short", "head").truncation, undefined);
});

test("the result store hands each result over once and stays bounded", async () => {
  const store = new ToolResultStore(2);
  const result = (text: string) => ({ text, isError: false, details: {} });
  store.set("a", result("a"));
  store.set("b", result("b"));
  store.set("c", result("c"));
  assert.equal(await store.take("a"), undefined, "the oldest was dropped");
  assert.equal((await store.take("b"))?.text, "b");
  assert.equal(await store.take("b"), undefined, "taken once");
  assert.equal(store.size, 1);
});

test("a result taken before Cursor reports it is waited for, and never hangs when dropped", async () => {
  const store = new ToolResultStore(1);
  store.expect("a");
  const early = store.take("a");
  store.set("a", { text: "late", isError: false, details: {} });
  assert.equal((await early)?.text, "late");

  store.expect("b");
  const dropped = store.take("b");
  store.expect("c");
  assert.equal((await dropped)?.isError, true);
});

// ---------------------------------------------------------------------------
// Usage: Pi reads it as one request's size, Cursor reports a run's sum
// ---------------------------------------------------------------------------

type CursorLine = Record<string, unknown> & {
  type: string;
  subtype?: string;
  usage?: unknown;
};

function parseLines(text: string): CursorLine[] {
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as CursorLine);
}

function toLines(events: CursorLine[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

/** The real two-round run, repeated to `rounds` rounds of tool calls, with Cursor's reported usage. */
async function runWithRounds(
  rounds: number,
  usage: Record<string, number>,
): Promise<string> {
  const events = parseLines(await fixture("cursor-usage-two-rounds.jsonl"));
  const first = events.findIndex((event) => event.type === "tool_call");
  const last = events.findLastIndex((event) => event.type === "tool_call");
  const pair = [events[first], events[first + 1]];
  const id = (pair[0]?.call_id as string) ?? "";
  const copies = Array.from({ length: rounds }, (_, round) =>
    pair.map((event) =>
      JSON.parse(JSON.stringify(event).split(id).join(`${id}-${round}`)),
    ),
  ).flat();
  const tail = events.slice(last + 1);
  const result = tail.at(-1);
  assert.ok(result && result.type === "result");
  result.usage = usage;
  return toLines([...events.slice(0, first), ...copies, ...tail]);
}

test("a run reports its average model call, not the sum Cursor sends", async () => {
  // Real capture: two tool rounds and an answer are three model calls, and Cursor
  // reported 8 input, 67,684 read and 38,540 written tokens summed over them.
  const run = await replay(await fixture("cursor-usage-two-rounds.jsonl"));
  assert.equal(toolCalls(run.message).length, 2);
  assert.deepEqual(
    {
      input: run.message.usage.input,
      output: run.message.usage.output,
      cacheRead: run.message.usage.cacheRead,
      cacheWrite: run.message.usage.cacheWrite,
      totalTokens: run.message.usage.totalTokens,
    },
    {
      input: 3,
      output: 195,
      cacheRead: 22_561,
      cacheWrite: 12_847,
      totalTokens: 35_606,
    },
  );
});

test("a single call is reported at its full size", async () => {
  // Real capture: a resumed run with no tools, so one model call over the whole chat.
  const run = await replay(
    await fixture("cursor-usage-after-two-rounds.jsonl"),
  );
  assert.equal(run.message.usage.totalTokens, 4 + 4 + 47_230 + 76);
});

test("the average trails the true context by under a third, even after a run that doubled it", async () => {
  const doubling = await replay(await fixture("cursor-usage-two-rounds.jsonl"));
  // The run after it asked for no tools, so its single call measures the true
  // context the doubling run left behind.
  const truth = await replay(
    await fixture("cursor-usage-after-two-rounds.jsonl"),
  );
  const lag =
    truth.message.usage.totalTokens - doubling.message.usage.totalTokens;
  assert.ok(lag > 0, "the average is the lower estimate");
  assert.ok(lag < truth.message.usage.totalTokens / 3, `lag was ${lag}`);
});

test("a long run on a small chat does not look like a context overflow", async () => {
  // Measured: five shell calls on a 24k-token chat were summed to 128,917 cache-read
  // tokens, over Haiku's 100k window. Pi treats input + cacheRead over the window as
  // a response that did not fit and compacts.
  const window = 100_000;
  const run = await replay(
    await runWithRounds(5, {
      inputTokens: 14,
      outputTokens: 379,
      cacheReadTokens: 128_917,
      cacheWriteTokens: 15_754,
    }),
  );
  assert.equal(toolCalls(run.message).length, 5);
  assert.ok(14 + 128_917 > window);
  assert.ok(run.message.usage.input + run.message.usage.cacheRead < window);
  // Five rounds and the answer: six model calls.
  assert.equal(run.message.usage.cacheRead, Math.round(128_917 / 6));
});

test("a run without usage leaves it at zero so Pi estimates from the transcript", async () => {
  const text = await fixture("cursor-usage-two-rounds.jsonl");
  const events = parseLines(text);
  for (const event of events) delete event.usage;
  const run = await replay(toLines(events));
  assert.equal(run.message.usage.totalTokens, 0);
  assert.equal(run.message.usage.cacheRead, 0);
});

test("malformed usage is ignored", async () => {
  const events = parseLines(await fixture("cursor-usage-two-rounds.jsonl"));
  for (const event of events)
    if (event.type === "result") event.usage = { inputTokens: "a lot" };
  const run = await replay(toLines(events));
  assert.equal(run.message.usage.totalTokens, 0);
});

test("a request offers tools when Pi declares them on the transcript or passes them", () => {
  const user = { role: "user", content: "go" };
  // Pi 0.86, as captured: tools are declared on the system message.
  assert.equal(
    offersTools({
      messages: [
        {
          role: "system",
          content: "You are a coding agent.",
          sections: [],
          timestamp: 1,
          toolsAdded: [{ name: "bash" }, { name: "cursor_bash" }],
        },
        user,
      ],
    }),
    true,
  );
  // Older Pi versions pass them as context.tools.
  assert.equal(
    offersTools({ tools: [{ name: "bash" }], messages: [user] }),
    true,
  );
});

test("a summary request offers no tools", () => {
  const user = { role: "user", content: "<conversation>...</conversation>" };
  // Pi's summary for compaction, as captured: a system message of its own, no tools.
  assert.equal(
    offersTools({
      messages: [
        { role: "system", content: "You summarize.", timestamp: 1 },
        user,
      ],
    }),
    false,
  );
  assert.equal(offersTools({ messages: [user] }), false);
  assert.equal(offersTools({ tools: [], messages: [user] }), false);
  assert.equal(
    offersTools({
      messages: [{ role: "system", content: "x", toolsAdded: [] }, user],
    }),
    false,
  );
  // Only a system message can declare tools.
  assert.equal(
    offersTools({ messages: [{ role: "user", toolsAdded: [{ name: "a" }] }] }),
    false,
  );
});

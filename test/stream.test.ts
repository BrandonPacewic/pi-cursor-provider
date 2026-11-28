import assert from "node:assert/strict";
import {
  access,
  chmod,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import extension from "../index.js";

const cli = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv.includes("models")) {
  console.log(process.env.TEST_MODELS ?? "auto - Auto");
} else {
  let prompt = "";
  process.stdin.on("data", (chunk) => { prompt += chunk; });
  process.stdin.on("end", () => {
    const args = process.argv.slice(2);
    writeFileSync(process.env.ARGS_FILE, JSON.stringify(args));
    appendFileSync(process.env.CALLS_FILE, JSON.stringify({ args, prompt }) + "\\n");
    writeFileSync(process.env.PROMPT_FILE, prompt);
    const callNumber = readFileSync(process.env.CALLS_FILE, "utf8").trim().split("\\n").length;
    const chatId = process.env.TEST_CHAT_PER_CALL ? "chat-" + callNumber : "chat-1";
    const resumeFailed = process.env.TEST_RESUME_FAIL && process.argv.includes("--resume");
    if (process.env.TEST_MALFORMED) console.log("not-json");
    else if (!process.env.TEST_EMPTY && !resumeFailed) console.log(JSON.stringify({ type: "assistant", session_id: chatId, timestamp_ms: 1, message: { role: "assistant", content: [{ type: "text", text: "partial" }] } }));
    if (process.env.TEST_HANG) setInterval(() => {}, 1_000);
    else process.exitCode = process.env.TEST_SUCCESS && !resumeFailed ? 0 : 1;
  });
}
`;

type RequestOptions = {
  modelId?: string;
  reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  sessionId?: string;
};

type ProviderModelWithThinkingLevelMap = {
  id: string;
  thinkingLevelMap?: { xhigh?: string; max?: string };
};

const LUNA_MODELS = [
  "gpt-5.6-luna-none - GPT-5.6 Luna None",
  "gpt-5.6-luna-low - GPT-5.6 Luna Low",
  "gpt-5.6-luna-medium - GPT-5.6 Luna Medium",
  "gpt-5.6-luna-high - GPT-5.6 Luna High",
  "gpt-5.6-luna-xhigh - GPT-5.6 Luna Extra High",
  "gpt-5.6-luna-max - GPT-5.6 Luna Max",
].join("\n");

// Pi sends tools with every normal turn. A request without any is a one-off, such as
// a compaction summary, which the provider keeps out of the conversation's chat.
const tools = [
  { name: "cursor_bash", description: "Run a shell command", parameters: {} },
];

// Pi 0.86 does not pass context.tools. It declares the tools on the transcript's
// system message, and a summary has a system message of its own without them. Both
// shapes are as captured from real Pi.
const declaredTools = {
  role: "system",
  content: "You are a coding agent.",
  timestamp: 1,
  toolsAdded: [
    { name: "cursor_bash", description: "Run a shell command", parameters: {} },
  ],
};
const summaryInstructions = {
  role: "system",
  content: "You summarize conversations.",
  timestamp: 1,
};

/** Tells `run` to end the chat the way Pi does when it compacts. */
const COMPACT = Symbol("compact");

let pendingRun = Promise.resolve();

async function run(
  flags: Record<string, string | undefined> = {},
  context: unknown = { messages: [] },
  nextContext?: unknown,
  request: RequestOptions = {},
  nextRequest: RequestOptions = request,
  later: unknown[] = [],
) {
  const previousRun = pendingRun;
  let release: (() => void) | undefined;
  pendingRun = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previousRun;
  try {
    return await runUnsafe(
      flags,
      context,
      nextContext,
      request,
      nextRequest,
      later,
    );
  } finally {
    release?.();
  }
}

async function runUnsafe(
  flags: Record<string, string | undefined> = {},
  context: unknown = { messages: [] },
  nextContext?: unknown,
  request: RequestOptions = {},
  nextRequest: RequestOptions = request,
  later: unknown[] = [],
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cursor-provider-test-"));
  const agentPath = join(dir, "agent.mjs");
  const argsPath = join(dir, "args.json");
  const callsPath = join(dir, "calls.jsonl");
  const promptPath = join(dir, "prompt.txt");
  await writeFile(agentPath, cli);
  await chmod(agentPath, 0o755);
  await writeFile(callsPath, "");

  const envKeys = [
    "CURSOR_AGENT_DISCOVERY_TIMEOUT_MS",
    "CURSOR_AGENT_PATH",
    "ARGS_FILE",
    "CALLS_FILE",
    "PROMPT_FILE",
    ...Object.keys(flags),
  ];
  const saved = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, {
    // A loaded machine can start the fake CLI slowly; discovery must not fall back to the static list.
    CURSOR_AGENT_DISCOVERY_TIMEOUT_MS: "120000",
    CURSOR_AGENT_PATH: agentPath,
    ARGS_FILE: argsPath,
    CALLS_FILE: callsPath,
    PROMPT_FILE: promptPath,
    ...flags,
  });
  for (const [key, value] of Object.entries(flags))
    if (value === undefined) delete process.env[key];

  let provider: ProviderConfig | undefined;
  const handlers = new Map<string, Array<() => unknown>>();
  await extension({
    registerProvider: (_name: string, config: ProviderConfig) => {
      provider = config;
    },
    registerCommand: () => {},
    registerTool: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    on: (name: string, handler: () => unknown) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
  } as unknown as ExtensionAPI);
  assert.ok(provider?.streamSimple);
  const streamSimple = provider.streamSimple;
  const model = {
    api: "cursor-cli",
    provider: "cursor",
    id: request.modelId ?? "auto",
  } as Parameters<typeof provider.streamSimple>[0];
  const collect = async (value: unknown, callRequest: RequestOptions) => {
    const streamOptions =
      callRequest.reasoning || callRequest.sessionId
        ? ({
            ...(callRequest.reasoning
              ? { reasoning: callRequest.reasoning }
              : {}),
            ...(callRequest.sessionId
              ? { sessionId: callRequest.sessionId }
              : {}),
          } as unknown as Parameters<typeof streamSimple>[2])
        : undefined;
    const events = [];
    const stream = streamSimple(
      model,
      value as Parameters<typeof streamSimple>[1],
      streamOptions,
    );
    for await (const event of stream) events.push(event);
    return events;
  };
  let events = await collect(context, request);
  if (nextContext) events = await collect(nextContext, nextRequest);
  for (const next of later) {
    if (next === COMPACT) {
      for (const handler of handlers.get("session_compact") ?? [])
        await handler();
    } else {
      events = await collect(next, nextRequest);
    }
  }

  // A hung CLI may not have written these yet on a loaded machine, and those tests do not read them.
  const readIfThere = (path: string, fallback: string) =>
    flags.TEST_HANG
      ? readFile(path, "utf8").catch(() => fallback)
      : readFile(path, "utf8");
  const args = JSON.parse(await readIfThere(argsPath, "[]"));
  const prompt = await readIfThere(promptPath, "");
  const calls = (await readFile(callsPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  await rm(dir, { recursive: true, force: true });
  Object.assign(process.env, saved);
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
  return {
    args,
    events,
    prompt,
    calls,
    models: (provider.models ?? []) as ProviderModelWithThinkingLevelMap[],
  };
}

test("safe defaults omit write and trust flags and surface a partial-output failure", async () => {
  const { args, events } = await run({
    CURSOR_AGENT_FORCE: undefined,
    CURSOR_AGENT_TRUST: undefined,
    CURSOR_API_KEY: "secret",
  });
  assert.equal(args.includes("--force"), false);
  assert.equal(args.includes("--trust"), false);
  assert.equal(args.includes("--approve-mcps"), false);
  assert.equal(args.includes("secret"), false);
  const lastEvent = events.at(-1);
  assert.ok(lastEvent);
  assert.equal(lastEvent.type, "error");
});

test("timed-out requests return an error that names the timeout", async () => {
  const { events } = await run({
    CURSOR_AGENT_TIMEOUT_MS: "1000",
    TEST_HANG: "1",
  });
  const lastEvent = events.at(-1);
  assert.ok(lastEvent);
  assert.equal(lastEvent.type, "error");
  assert.ok(lastEvent.type === "error");
  assert.match(lastEvent.error.errorMessage ?? "", /timed out after 1000ms/);
});

test("inline images are removed after the CLI finishes", async () => {
  const { prompt } = await run(
    {},
    {
      messages: [
        {
          role: "user",
          content: [
            { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
          ],
        },
      ],
    },
  );
  const path = prompt.match(/[^\s]*pi-cursor-provider-[^\s]+/u)?.[0];
  assert.ok(path);
  await assert.rejects(access(path));
});

test("successful turns resume the Cursor chat with only the latest user message", async () => {
  const { args, prompt } = await run(
    { TEST_SUCCESS: "1" },
    { tools, messages: [{ role: "user", content: "first" }] },
    {
      tools,
      messages: [
        { role: "user", content: "first" },
        {
          role: "assistant",
          content: [{ type: "text", text: "partial" }],
        },
        { role: "user", content: "second" },
      ],
    },
  );
  assert.deepEqual(args.slice(-2), ["--resume", "chat-1"]);
  assert.equal(prompt, "second");
});

test("main and supervision sessions keep separate Cursor chats", async () => {
  const { calls } = await run(
    { TEST_SUCCESS: "1" },
    { tools, messages: [{ role: "user", content: "main wake" }] },
    {
      tools,
      messages: [{ role: "user", content: "supervision wake" }],
    },
    { sessionId: "main-session" },
    { sessionId: "branch-session" },
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.includes("--resume"), false);
  assert.equal(calls[1].args.includes("--resume"), false);
});

test("a failed resume retries once with the full Pi context", async () => {
  const { args, events, prompt } = await run(
    { TEST_SUCCESS: "1", TEST_RESUME_FAIL: "1" },
    { tools, messages: [{ role: "user", content: "first" }] },
    {
      tools,
      messages: [
        { role: "user", content: "first" },
        {
          role: "assistant",
          content: [{ type: "text", text: "partial" }],
        },
        { role: "user", content: "second" },
      ],
    },
  );
  assert.equal(args.includes("--resume"), false);
  assert.match(prompt, /\[User\]\nfirst/);
  assert.match(prompt, /\[User\]\nsecond/);
  assert.equal(events.at(-1)?.type, "done");
});

test("a request that offers no tools runs in a chat of its own and leaves the conversation's chat alone", async () => {
  // Pi asks for a summary with no tools, carrying the whole conversation in one message.
  const summary = {
    messages: [
      summaryInstructions,
      {
        role: "user",
        content: "<conversation>a long exchange</conversation>",
        timestamp: 2,
      },
    ],
  };
  const { calls } = await run(
    { TEST_SUCCESS: "1", TEST_CHAT_PER_CALL: "1" },
    {
      messages: [
        declaredTools,
        { role: "user", content: "first", timestamp: 2 },
      ],
    },
    summary,
    {},
    {},
    [
      {
        messages: [
          declaredTools,
          { role: "user", content: "first", timestamp: 2 },
          {
            role: "assistant",
            content: [{ type: "text", text: "partial" }],
            timestamp: 3,
          },
          { role: "user", content: "second", timestamp: 4 },
        ],
      },
    ],
  );
  assert.equal(calls.length, 3);
  // The summary is not resumed into the conversation and carries all of its text.
  assert.equal(calls[1].args.includes("--resume"), false);
  assert.match(
    calls[1].prompt,
    /<conversation>a long exchange<\/conversation>/,
  );
  // The conversation still resumes its own chat, not the summary's.
  assert.deepEqual(calls[2].args.slice(-2), ["--resume", "chat-1"]);
  assert.equal(calls[2].prompt, "second");
});

test("compaction ends the Cursor chat so the compacted context is sent again in full", async () => {
  const { calls } = await run(
    { TEST_SUCCESS: "1", TEST_CHAT_PER_CALL: "1" },
    { tools, messages: [{ role: "user", content: "first" }] },
    undefined,
    {},
    {},
    [
      COMPACT,
      {
        tools,
        messages: [
          {
            role: "user",
            content: "Summary of the conversation so far: the build is green.",
          },
          { role: "user", content: "second" },
        ],
      },
    ],
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.includes("--resume"), false);
  assert.match(calls[1].prompt, /the build is green/);
  assert.match(calls[1].prompt, /second/);
});

test("successful empty output is reported as an error", async () => {
  const { events } = await run({ TEST_SUCCESS: "1", TEST_EMPTY: "1" });
  const last = events.at(-1);
  assert.equal(last?.type, "error");
  assert.match(
    last?.type === "error" ? (last.error.errorMessage ?? "") : "",
    /no assistant output/,
  );
});

test("malformed output is reported as a protocol error", async () => {
  const { events } = await run({ TEST_SUCCESS: "1", TEST_MALFORMED: "1" });
  const last = events.at(-1);
  assert.equal(last?.type, "error");
  assert.match(
    last?.type === "error" ? (last.error.errorMessage ?? "") : "",
    /malformed stream lines/,
  );
});

test("explicit flags enable write and trust", async () => {
  const { args } = await run({
    CURSOR_AGENT_FORCE: "1",
    CURSOR_AGENT_TRUST: "1",
  });
  assert.equal(args.includes("--force"), true);
  assert.equal(args.includes("--trust"), true);
  assert.equal(args.includes("--approve-mcps"), true);
});

test("advertises Cursor's discovered extended thinking levels", async () => {
  const { models } = await run({ TEST_MODELS: LUNA_MODELS, TEST_SUCCESS: "1" });
  const luna = models.find((model) => model.id === "gpt-5.6-luna");
  assert.ok(luna);
  assert.deepEqual(luna.thinkingLevelMap, {
    xhigh: "xhigh",
    max: "max",
  });
});

test("maps Luna's extended and off thinking levels to Cursor variants", async () => {
  const flags = { TEST_MODELS: LUNA_MODELS, TEST_SUCCESS: "1" };
  const modelId = "gpt-5.6-luna";

  const xhigh = await run(flags, undefined, undefined, {
    modelId,
    reasoning: "xhigh",
  });
  assert.equal(
    xhigh.args[xhigh.args.indexOf("--model") + 1],
    "gpt-5.6-luna-xhigh",
  );

  const max = await run(flags, undefined, undefined, {
    modelId,
    reasoning: "max",
  });
  assert.equal(max.args[max.args.indexOf("--model") + 1], "gpt-5.6-luna-max");

  const off = await run(flags, undefined, undefined, { modelId });
  assert.equal(off.args[off.args.indexOf("--model") + 1], "gpt-5.6-luna-none");
});

const piSystemMessage = {
  role: "system",
  content: "",
  timestamp: 0,
  sections: {
    tools: "<tools>\n- bash: Execute bash commands\n</tools>",
    rules: "<rules>\n- Use bash for file operations\n</rules>",
    project_context:
      "<project_context>\nNever use the em dash\n</project_context>",
    skills: "<skills>demo skill at /work/SKILL.md</skills>",
  },
};

test("a fresh chat gets Pi's project instructions and skills but not Pi's tool text, and a resumed chat does not resend them", async () => {
  const first = {
    tools,
    messages: [
      piSystemMessage,
      { role: "user", content: "hello", timestamp: 1 },
    ],
  };
  const second = {
    tools,
    messages: [
      piSystemMessage,
      { role: "user", content: "hello", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "partial" }],
        timestamp: 2,
      },
      { role: "user", content: "again", timestamp: 3 },
    ],
  };
  const { calls } = await run({ TEST_SUCCESS: "1" }, first, second);
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /^\[System\]\n/);
  assert.match(calls[0].prompt, /Never use the em dash/);
  assert.match(calls[0].prompt, /demo skill at \/work\/SKILL\.md/);
  assert.equal(calls[0].prompt.includes("Use bash for file operations"), false);
  assert.equal(calls[1].prompt.includes("[System]"), false);
  assert.equal(calls[1].prompt, "again");
});

test("CURSOR_PI_SYSTEM_PROMPT=off sends no system block", async () => {
  const { prompt } = await run(
    { TEST_SUCCESS: "1", CURSOR_PI_SYSTEM_PROMPT: "off" },
    {
      messages: [
        piSystemMessage,
        { role: "user", content: "hello", timestamp: 1 },
      ],
    },
  );
  assert.equal(prompt.includes("[System]"), false);
});

async function loadExtension(env: Record<string, string | undefined>) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cursor-provider-entry-"));
  const agentPath = join(dir, "agent.mjs");
  await writeFile(agentPath, cli);
  await chmod(agentPath, 0o755);
  const keys = [
    "CURSOR_AGENT_DISCOVERY_TIMEOUT_MS",
    "CURSOR_AGENT_PATH",
    "AGENT_PATH",
    "CALLS_FILE",
    "ARGS_FILE",
    "PROMPT_FILE",
    ...Object.keys(env),
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    CURSOR_AGENT_DISCOVERY_TIMEOUT_MS: "120000",
    CURSOR_AGENT_PATH: agentPath,
    CALLS_FILE: join(dir, "calls.jsonl"),
    ARGS_FILE: join(dir, "args.json"),
    PROMPT_FILE: join(dir, "prompt.txt"),
    ...env,
  });
  for (const [key, value] of Object.entries(env))
    if (value === undefined) delete process.env[key];

  const registrations: ProviderConfig[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: unknown) => unknown }
  >();
  await extension({
    registerProvider: (_name: string, config: ProviderConfig) => {
      registrations.push(config);
    },
    registerCommand: (
      name: string,
      command: { handler: (args: string, ctx: unknown) => unknown },
    ) => {
      commands.set(name, command);
    },
    registerTool: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI);
  const notices: Array<{ message: string; level: string }> = [];
  const ctx = {
    hasUI: true,
    cwd: "/work",
    model: undefined,
    ui: {
      notify: (message: string, level: string) =>
        notices.push({ message, level }),
    },
    sessionManager: { getSessionId: () => "session", getEntries: () => [] },
  };
  const restore = async () => {
    Object.assign(process.env, saved);
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
    await rm(dir, { recursive: true, force: true });
  };
  return {
    registrations,
    handlers,
    commands,
    notices,
    ctx,
    restore,
    agentPath,
  };
}

test("a failed model discovery lists only the fallback model and says so", async () => {
  const loaded = await loadExtension({
    CURSOR_AGENT_PATH: "/nonexistent/agent",
  });
  try {
    assert.deepEqual(
      (loaded.registrations[0].models ?? []).map((model) => model.id),
      ["auto"],
    );
    await loaded.handlers.get("session_start")?.({}, loaded.ctx);
    assert.equal(loaded.notices.length, 1);
    assert.equal(loaded.notices[0].level, "warning");
    assert.match(loaded.notices[0].message, /model discovery failed/);
    assert.match(loaded.notices[0].message, /\/cursor-models/);
  } finally {
    await loaded.restore();
  }
});

test("/cursor-models re-runs discovery and re-registers the provider", async () => {
  const loaded = await loadExtension({
    TEST_MODELS: "auto - Auto\ncomposer-2.5 - Composer 2.5",
  });
  try {
    assert.deepEqual(
      (loaded.registrations[0].models ?? []).map((model) => model.id),
      ["auto", "composer-2.5"],
    );
    process.env["TEST_MODELS"] =
      "auto - Auto\ncomposer-2.5 - Composer 2.5\ncomposer-2.5-fast - Composer 2.5 Fast\ngemini-9 - Gemini 9";
    await loaded.commands.get("cursor-models")?.handler("", loaded.ctx);
    assert.equal(loaded.registrations.length, 2);
    assert.deepEqual(
      (loaded.registrations[1].models ?? []).map((model) => model.id),
      ["auto", "composer-2.5", "composer-2.5-fast", "gemini-9"],
    );
    assert.equal(loaded.notices.at(-1)?.level, "info");
    assert.match(
      loaded.notices.at(-1)?.message ?? "",
      /4 variants in 4 models/,
    );
  } finally {
    await loaded.restore();
  }
});

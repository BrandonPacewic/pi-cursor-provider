import assert from "node:assert/strict";
import test from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import {
  CURSOR_PROMPT_NOTE,
  cursorSystemPrompt,
  systemPromptMode,
} from "../system-prompt.js";

const piSystem = {
  role: "system",
  content: "",
  timestamp: 0,
  sections: {
    preamble: "You are an expert coding assistant operating inside pi.",
    tools:
      "<tools>\n- read: Read file contents\n- bash: Execute bash commands\n</tools>",
    rules: "<rules>\n- Use bash for file operations\n</rules>",
    docs: "<docs>\nPi documentation: /opt/pi/README.md\n</docs>",
    project_context:
      "<project_context>\n# global agent instructions\n- Never use the em dash\n</project_context>",
    skills:
      "<skills>\n<available_skills><skill><name>demo</name><location>/work/.agents/skills/demo/SKILL.md</location></skill></available_skills>\n</skills>",
    cwd: "<cwd>/work</cwd>",
  },
} as const;

const contextOf = (...messages: unknown[]) =>
  ({ messages }) as unknown as Context;
const user = { role: "user", content: "hello", timestamp: 1 };

test("filtered mode keeps project instructions, skills and cwd and drops Pi's own tool text", () => {
  const text = cursorSystemPrompt(contextOf(piSystem, user), "filtered");
  assert.ok(text);
  assert.ok(text.startsWith(CURSOR_PROMPT_NOTE));
  assert.match(text, /Never use the em dash/);
  assert.match(text, /SKILL\.md/);
  assert.match(text, /<cwd>\/work<\/cwd>/);
  for (const dropped of [
    "operating inside pi",
    "read: Read file contents",
    "Use bash for file operations",
    "Pi documentation",
  ])
    assert.equal(text.includes(dropped), false, dropped);
});

test("full mode sends every section", () => {
  const text = cursorSystemPrompt(contextOf(piSystem, user), "full");
  assert.ok(text);
  for (const kept of [
    "operating inside pi",
    "read: Read file contents",
    "Use bash for file operations",
    "Pi documentation",
    "Never use the em dash",
  ])
    assert.match(text, new RegExp(kept.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("off mode sends nothing", () => {
  assert.equal(cursorSystemPrompt(contextOf(piSystem, user), "off"), undefined);
});

test("a section Pi adds later passes through the filter", () => {
  const withNew = {
    ...piSystem,
    sections: {
      ...piSystem.sections,
      extension_notes: "<extension_notes>Be kind.</extension_notes>",
    },
  };
  const text = cursorSystemPrompt(contextOf(withNew, user), "filtered");
  assert.match(text ?? "", /Be kind\./);
});

test("later system messages patch and remove sections before filtering", () => {
  const patch = {
    role: "system",
    content: "",
    timestamp: 2,
    sections: { cwd: "<cwd>/elsewhere</cwd>", skills: null },
  };
  const text = cursorSystemPrompt(contextOf(piSystem, user, patch), "filtered");
  assert.ok(text);
  assert.match(text, /<cwd>\/elsewhere<\/cwd>/);
  assert.equal(text.includes("SKILL.md"), false);
});

test("a legacy plain systemPrompt field is forwarded whole", () => {
  const legacy = {
    systemPrompt: "Legacy prompt text",
    messages: [user],
  } as unknown as Context;
  const text = cursorSystemPrompt(legacy, "filtered");
  assert.ok(text?.endsWith("Legacy prompt text"));
});

test("no system prompt means no block", () => {
  assert.equal(cursorSystemPrompt(contextOf(user), "filtered"), undefined);
});

test("the mode comes from CURSOR_PI_SYSTEM_PROMPT and defaults to filtered", () => {
  assert.equal(systemPromptMode(undefined), "filtered");
  assert.equal(systemPromptMode("off"), "off");
  assert.equal(systemPromptMode(" FULL "), "full");
  assert.equal(systemPromptMode("nonsense"), "filtered");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  type CursorModelDef,
  familyDisplayName,
  ModelCatalog,
  parseAgentModelsOutput,
} from "../models.js";

// `agent models` as of Cursor CLI 2026.12.15: 180 variants in 31 families.
const fixture = readFileSync(
  join(import.meta.dirname, "..", "..", "test", "fixtures", "agent-models.txt"),
  "utf8",
);
const defs = parseAgentModelsOutput(fixture);
const catalog = new ModelCatalog(defs);
const models = catalog.providerModels();

test("the fixture is the whole `agent models` list", () => {
  assert.equal(defs.length, 180);
});

test("every Cursor variant can be selected from some registered model", () => {
  assert.deepEqual(
    catalog.unreachable().map((def) => def.id),
    [],
  );
});

test("the 31 families gain a fast lane where Cursor has fast variants and a no-thinking lane where thinking hides an effort ladder", () => {
  const ids = models.map((model) => model.id);
  assert.equal(ids.length, 43);
  for (const id of [
    "composer-2.5-fast",
    "claude-opus-5-5-fast",
    "gpt-6.2-sol-fast",
    "gpt-6.1-sol-fast",
    "gpt-6-sol-fast",
    "gpt-6.1-terra-fast",
    "gpt-6-luna-fast",
    "claude-opus-5-no-thinking",
    "claude-opus-4-8-no-thinking",
    "claude-sonnet-5-no-thinking",
    "claude-4.6-sonnet-no-thinking",
    "claude-haiku-5-5-no-thinking",
  ])
    assert.ok(ids.includes(id), id);
  // Opus 5.5 and Sonnet 5.5 have no thinking variants, so their main lanes already reach every effort.
  assert.equal(ids.includes("claude-opus-5-5-no-thinking"), false);
  assert.equal(ids.includes("claude-sonnet-5-5-no-thinking"), false);
});

test("model ids and names are unique and clean", () => {
  const ids = new Set(models.map((model) => model.id));
  const names = new Set(models.map((model) => model.name));
  assert.equal(ids.size, models.length);
  assert.equal(names.size, models.length);
  for (const model of models) {
    assert.match(model.name, /\(Cursor\)$/);
    assert.equal(/\s{2,}/.test(model.name), false, model.name);
  }
  assert.equal(
    models.find((model) => model.id === "claude-haiku-5-5-no-thinking")?.name,
    "Claude Haiku 5.5 No Thinking (Cursor)",
  );
  assert.equal(
    models.find((model) => model.id === "claude-haiku-5-5")?.name,
    "Claude Haiku 5.5 (Cursor)",
  );
});

test("fast lanes select the fast variants", () => {
  assert.equal(catalog.toCursorId("composer-2.5"), "composer-2.5");
  assert.equal(catalog.toCursorId("composer-2.5-fast"), "composer-2.5-fast");
  assert.equal(
    catalog.toCursorId("claude-opus-5-5-fast", "high"),
    "claude-opus-5-5-high-fast",
  );
  assert.equal(
    catalog.toCursorId("claude-opus-5-5-fast", "low"),
    "claude-opus-5-5-low-fast",
  );
  assert.equal(
    catalog.toCursorId("claude-opus-5-5", "high"),
    "claude-opus-5-5-high",
  );
});

test("no-thinking lanes select the plain effort ladder and main lanes keep selecting thinking variants", () => {
  assert.equal(
    catalog.toCursorId("claude-opus-4-8-no-thinking", "xhigh"),
    "claude-opus-4-8-xhigh",
  );
  assert.equal(
    catalog.toCursorId("claude-opus-4-8-no-thinking", "max"),
    "claude-opus-4-8-max",
  );
  assert.equal(
    catalog.toCursorId("claude-opus-4-8", "xhigh"),
    "claude-opus-4-8-thinking-xhigh",
  );
  assert.equal(
    catalog.toCursorId("claude-haiku-5-5", "low"),
    "claude-haiku-5-5-thinking-low",
  );
  assert.equal(
    catalog.toCursorId("claude-haiku-5-5-no-thinking", "max"),
    "claude-haiku-5-5-max",
  );
});

test("off still prefers the no-reasoning variant, in the fast lane too", () => {
  assert.equal(catalog.toCursorId("gpt-5.6-luna"), "gpt-5.6-luna-none");
  assert.equal(catalog.toCursorId("gpt-5.6-luna", "max"), "gpt-5.6-luna-max");
  assert.equal(catalog.toCursorId("gpt-6-sol"), "gpt-6-sol-none");
  assert.equal(catalog.toCursorId("gpt-6-sol-fast"), "gpt-6-sol-none-fast");
  assert.equal(catalog.toCursorId("gpt-6-luna-fast"), "gpt-6-luna-none-fast");
  assert.equal(
    catalog.toCursorId("gpt-6.1-terra-fast"),
    "gpt-6.1-terra-none-fast",
  );
  assert.equal(
    catalog.toCursorId("gpt-6-sol-fast", "max"),
    "gpt-6-sol-max-fast",
  );
});

test("Opus 5.5 offers exactly the efforts Cursor lists, plain and fast", () => {
  const levels = ["low", "medium", "high"] as const;
  for (const level of levels) {
    assert.equal(
      catalog.toCursorId("claude-opus-5-5", level),
      `claude-opus-5-5-${level}`,
    );
    assert.equal(
      catalog.toCursorId("claude-opus-5-5-fast", level),
      `claude-opus-5-5-${level}-fast`,
    );
  }
  for (const id of ["claude-opus-5-5", "claude-opus-5-5-fast"]) {
    const model = models.find((candidate) => candidate.id === id);
    assert.equal(model?.reasoning, true, id);
    assert.equal(model?.thinkingLevelMap, undefined, id);
  }
  assert.equal(
    models.find((model) => model.id === "claude-opus-5-5")?.name,
    "Claude Opus 5.5 1M (Cursor)",
  );
  assert.equal(
    models.find((model) => model.id === "claude-opus-5-5-fast")?.name,
    "Claude Opus 5.5 1M Fast (Cursor)",
  );
});

test("a model Cursor adds later is registered on every level it lists without a code change", () => {
  const astra = [
    "gpt-6.3-astra-low - GPT-6.3 Astra Low",
    "gpt-6.3-astra-low-fast - GPT-6.3 Astra Low Fast",
    "gpt-6.3-astra-medium - GPT-6.3 Astra Medium",
    "gpt-6.3-astra-medium-fast - GPT-6.3 Astra Medium Fast",
    "gpt-6.3-astra-high - GPT-6.3 Astra High",
    "gpt-6.3-astra-high-fast - GPT-6.3 Astra High Fast",
    "gpt-6.3-astra-xhigh - GPT-6.3 Astra Extra High",
    "gpt-6.3-astra-xhigh-fast - GPT-6.3 Astra Extra High Fast",
    "gpt-6.3-astra-max - GPT-6.3 Astra Max",
    "gpt-6.3-astra-max-fast - GPT-6.3 Astra Max Fast",
  ].join("\n");
  const grown = new ModelCatalog(
    parseAgentModelsOutput(`${fixture}\n${astra}\n`),
  );
  assert.deepEqual(
    grown.unreachable().map((def) => def.id),
    [],
  );
  const ids = grown.providerModels().map((model) => model.id);
  assert.ok(ids.includes("gpt-6.3-astra"));
  assert.ok(ids.includes("gpt-6.3-astra-fast"));
  assert.equal(
    grown.toCursorId("gpt-6.3-astra", "xhigh"),
    "gpt-6.3-astra-xhigh",
  );
  assert.equal(grown.toCursorId("gpt-6.3-astra", "max"), "gpt-6.3-astra-max");
  assert.equal(
    grown.toCursorId("gpt-6.3-astra-fast", "max"),
    "gpt-6.3-astra-max-fast",
  );
  const model = grown
    .providerModels()
    .find((candidate) => candidate.id === "gpt-6.3-astra");
  assert.deepEqual(model?.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
});

test("a variant that cannot be told apart from another is reported, not dropped silently", () => {
  const twins: CursorModelDef[] = [
    {
      id: "twin-high",
      name: "Twin High",
      reasoning: true,
      contextWindow: 1,
      maxTokens: 1,
    },
    {
      id: "twin-high[ctx=1m]",
      name: "Twin High 1M",
      reasoning: true,
      contextWindow: 1,
      maxTokens: 1,
    },
  ];
  const found = new ModelCatalog(twins).unreachable().map((def) => def.id);
  assert.equal(found.length, 1);
});

test("display names drop effort, speed and thinking words", () => {
  assert.equal(
    familyDisplayName("Claude Opus 5.5 1M Low Fast"),
    "Claude Opus 5.5 1M",
  );
  assert.equal(
    familyDisplayName("Claude Haiku 5.5  Low No Thinking"),
    "Claude Haiku 5.5",
  );
  assert.equal(
    familyDisplayName("Claude Opus 5 1M Medium Thinking"),
    "Claude Opus 5 1M",
  );
  assert.equal(familyDisplayName("Composer 2.5 Fast"), "Composer 2.5");
});

test("Haiku reports the window where Cursor's price steps up and no other model is capped", () => {
  // Above 100k input tokens a Haiku 5.5 request bills five times as much.
  const haiku = models.filter((model) =>
    model.id.startsWith("claude-haiku-5-5"),
  );
  assert.deepEqual(haiku.map((model) => model.id).sort(), [
    "claude-haiku-5-5",
    "claude-haiku-5-5-no-thinking",
  ]);
  for (const model of models) {
    const expected = model.id.startsWith("claude-haiku-5-5")
      ? 100_000
      : 200_000;
    assert.equal(model.contextWindow, expected, model.id);
  }
});

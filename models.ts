/**
 * Cursor model catalog.
 *
 * `agent models` lists one id per variant, e.g. `claude-opus-5-5-high-fast`. A variant is a point on
 * three axes: effort (none, low, medium, high, xhigh, max), thinking (on or off) and speed (fast).
 * Pi's model picker has one more dial, the thinking level, which this provider maps to effort.
 *
 * To make every variant reachable the catalog registers one Pi model per *lane*:
 *
 *   main          every variant of a family; the thinking level picks effort and thinking
 *   fast          `<family>-fast`, only the `-fast` variants
 *   no-thinking   `<family>-no-thinking`, the non-thinking effort ladder of a family that also has
 *                 thinking variants, created only when the main lane cannot reach it
 *
 * `ModelCatalog.unreachable()` reports any variant no lane and no offered level can select, so a new
 * Cursor naming scheme shows up as a warning and a failing test instead of a silently missing model.
 */

export interface CursorModelDef {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

export interface ParsedCursorModelId {
  family: string;
  effort?: string;
  thinking: boolean;
  fast: boolean;
}

export type ReasoningLevel =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type LaneKind = "main" | "fast" | "no-thinking";

export interface ModelLane {
  /** The Pi model id. */
  id: string;
  family: string;
  kind: LaneKind;
  variants: CursorModelDef[];
}

export interface ProviderModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: { xhigh?: string; max?: string };
}

const EFFORT_SUFFIXES = [
  "extra-high",
  "xhigh",
  "minimal",
  "medium",
  "none",
  "low",
  "high",
  "max",
] as const;

/**
 * Static fallback list. Used when `agent models` fails or times out, and as an attribute lookup
 * table for models discovered dynamically.
 */
export const STATIC_MODELS: CursorModelDef[] = [
  {
    id: "auto",
    name: "Auto",
    reasoning: false,
    contextWindow: 200000,
    maxTokens: 32768,
  },
];

/**
 * Cursor bills a request at a higher rate once its input passes a size, and Pi
 * decides when to compact from the model's window. A family listed here reports
 * that size as its window, so Pi compacts below it: its footer shows how close the
 * chat is to the price step, and automatic compaction starts the usual reserve
 * (16k by default) before it. Haiku 5.5 bills five times as much above 100k input
 * tokens, though Cursor lets its context grow to 300k.
 */
const PRICE_STEP_WINDOWS: Record<string, number> = {
  "claude-haiku-5-5": 100_000,
};

/** Old Pi / CLI ids → current family id. */
const COMPAT_CANONICAL: Record<string, string> = {
  "claude-sonnet-4-5": "claude-4.5-sonnet",
  "claude-sonnet-4-6": "claude-4.6-sonnet",
  "claude-opus-4-5": "claude-4.5-opus",
  "claude-opus-4-6": "claude-4.6-opus",
  "sonnet-4.5": "claude-4.5-sonnet",
  "sonnet-4.6": "claude-4.6-sonnet",
  "opus-4.5": "claude-4.5-opus",
  "opus-4.6": "claude-4.6-opus",
  "gemini-3-pro-preview": "gemini-3.1-pro",
  "gemini-3-flash-preview": "gemini-3-flash",
  "grok-code-fast-1": "cursor-grok-4.6",
  grok: "cursor-grok-4.6",
  "composer-1": "composer-2.5",
  "composer-1.5": "composer-2.5",
  "gpt-5.2-codex": "gpt-5.3-codex",
  "gpt-5.2-codex-fast": "gpt-5.3-codex",
  "gpt-5.1-codex-max": "gpt-5.3-codex",
};

const STATIC_MODELS_MAP = new Map<string, CursorModelDef>();
for (const m of STATIC_MODELS) {
  STATIC_MODELS_MAP.set(m.id, m);
  STATIC_MODELS_MAP.set(parseCursorModelId(m.id).family, m);
}

function stripModelParams(id: string): string {
  const bracket = id.indexOf("[");
  return bracket >= 0 ? id.slice(0, bracket) : id;
}

export function parseCursorModelId(id: string): ParsedCursorModelId {
  let rest = stripModelParams(id);
  let fast = false;
  let thinking = false;
  let effort: string | undefined;

  if (rest.endsWith("-fast")) {
    fast = true;
    rest = rest.slice(0, -5);
  }
  if (rest.endsWith("-thinking")) {
    thinking = true;
    rest = rest.slice(0, -9);
  }
  for (const suffix of EFFORT_SUFFIXES) {
    const token = `-${suffix}`;
    if (rest.endsWith(token)) {
      effort = suffix;
      rest = rest.slice(0, -token.length);
      break;
    }
  }
  if (rest.endsWith("-thinking")) {
    thinking = true;
    rest = rest.slice(0, -9);
  }

  return { family: rest, effort, thinking, fast };
}

function resolveFamily(modelId: string): string {
  const raw = stripModelParams(modelId);
  if (COMPAT_CANONICAL[raw]) return COMPAT_CANONICAL[raw];
  const family = parseCursorModelId(raw).family;
  return COMPAT_CANONICAL[family] ?? family;
}

function reasoningToEffort(level?: string): string | undefined {
  switch (level as ReasoningLevel | undefined) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

/**
 * The variant of `defs` that best matches a Pi thinking level. `fallbackId` is returned when
 * `defs` is empty. Pi represents its "off" setting by omitting `reasoning`.
 */
export function pickFrom(
  defs: CursorModelDef[],
  fallbackId: string,
  reasoning?: string,
  preferProviderDefault = false,
): string {
  const wantThinking = Boolean(reasoning);
  const wantEffort = reasoningToEffort(reasoning);
  const familyHasThinking = defs.some((d) => parseCursorModelId(d.id).thinking);

  if (defs.length === 0) {
    if (wantEffort) return `${fallbackId}[effort=${wantEffort}]`;
    return fallbackId;
  }

  const fastLane = defs.every((d) => parseCursorModelId(d.id).fast);

  // When the catalog offers a no-reasoning variant, prefer it for actual "off" turns.
  // Registration still uses the provider default for the model label.
  if (!reasoning && !preferProviderDefault) {
    const noneVariant = defs.find((def) => {
      const parsed = parseCursorModelId(def.id);
      return parsed.fast === fastLane && parsed.effort === "none";
    });
    if (noneVariant) return noneVariant.id;
  }

  let bestId = defs[0].id;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const def of defs) {
    const parsed = parseCursorModelId(def.id);
    let score = 0;
    if (parsed.fast !== fastLane) score -= 100;
    if (familyHasThinking && wantThinking) {
      score += parsed.thinking ? 50 : -50;
    } else if (parsed.thinking) {
      score -= 50;
    }
    if (wantEffort) {
      if (parsed.effort === wantEffort) score += 40;
      else if (
        wantEffort === "xhigh" &&
        (parsed.effort === "extra-high" || parsed.effort === "max")
      )
        score += 30;
      else if (
        wantEffort === "low" &&
        (parsed.effort === "none" || parsed.effort === "minimal")
      )
        score += 20;
      else if (parsed.effort == null && wantEffort === "medium") score += 25;
    } else if (def.id === fallbackId || parsed.effort == null) {
      score += 40;
    } else if (parsed.effort === "medium") {
      score += 30;
    } else if (parsed.effort === "high") {
      score += 20;
    } else if (parsed.effort === "max") {
      score += 10;
    }
    if (score > bestScore) {
      bestScore = score;
      bestId = def.id;
    }
  }

  return bestId;
}

function inferReasoning(id: string): boolean {
  return /(-thinking|-high|-xhigh|-extra-high|-max-high|-max)$/.test(id);
}

function inferAttrs(
  id: string,
): Pick<CursorModelDef, "reasoning" | "contextWindow" | "maxTokens"> {
  const family = parseCursorModelId(id).family;
  const known = STATIC_MODELS_MAP.get(id) ?? STATIC_MODELS_MAP.get(family);
  if (known) {
    return {
      reasoning: known.reasoning,
      contextWindow: known.contextWindow,
      maxTokens: known.maxTokens,
    };
  }
  // The CLI does not expose limits; keep unknown models conservative.
  return {
    reasoning: inferReasoning(id),
    contextWindow: 200_000,
    maxTokens: 32_768,
  };
}

/** `agent models` output → variant definitions. */
export function parseAgentModelsOutput(output: string): CursorModelDef[] {
  const results: CursorModelDef[] = [];
  const lineRe =
    /^([a-zA-Z0-9][a-zA-Z0-9._-]*)\s+-\s+(.+?)(?:\s+\((?:current|default|current,\s*default)\))?$/;

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith("Available") ||
      trimmed.startsWith("Tip:")
    )
      continue;
    const match = lineRe.exec(trimmed);
    if (!match) continue;

    const id = match[1].trim();
    const rawName = match[2].trim();
    const attrs = inferAttrs(id);
    results.push({
      id,
      name: rawName,
      reasoning: attrs.reasoning,
      contextWindow: attrs.contextWindow,
      maxTokens: attrs.maxTokens,
    });
  }
  return results;
}

/** The display name of a family without effort, speed or thinking words. */
export function familyDisplayName(name: string): string {
  return name
    .replace(/\s+\(NO ZDR\)$/i, "")
    .replace(/\s+No Thinking$/i, "")
    .replace(/\s+Thinking$/i, "")
    .replace(/\s+(None|Minimal|Low|Medium|High|Extra High|Max)(\s+Fast)?$/i, "")
    .replace(/\s+Thinking$/i, "")
    .replace(/\s+Fast$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function thinkingLevelMapFor(
  variants: CursorModelDef[],
): { xhigh?: string; max?: string } | undefined {
  const efforts = new Set(
    variants.map((variant) => parseCursorModelId(variant.id).effort),
  );
  const thinkingLevelMap: { xhigh?: string; max?: string } = {};

  if (efforts.has("xhigh") || efforts.has("extra-high")) {
    thinkingLevelMap.xhigh = "xhigh";
  }
  if (efforts.has("max")) thinkingLevelMap.max = "max";

  return Object.keys(thinkingLevelMap).length > 0
    ? thinkingLevelMap
    : undefined;
}

/** The thinking levels Pi offers for a model: `undefined` is "off". */
function offeredLevels(model: ProviderModel): Array<string | undefined> {
  if (!model.reasoning) return [undefined];
  const levels: Array<string | undefined> = [
    undefined,
    "minimal",
    "low",
    "medium",
    "high",
  ];
  if (model.thinkingLevelMap?.xhigh) levels.push("xhigh");
  if (model.thinkingLevelMap?.max) levels.push("max");
  return levels;
}

const LANE_SUFFIX: Record<LaneKind, string> = {
  main: "",
  fast: " Fast",
  "no-thinking": " No Thinking",
};

export class ModelCatalog {
  readonly defs: CursorModelDef[];
  readonly lanes: ModelLane[];
  private readonly byId = new Map<string, ModelLane>();

  constructor(defs: CursorModelDef[]) {
    this.defs = defs;
    const families = new Map<string, CursorModelDef[]>();
    for (const def of defs) {
      const family = resolveFamily(def.id);
      const list = families.get(family) ?? [];
      list.push(def);
      families.set(family, list);
    }

    this.lanes = [];
    for (const [family, variants] of families) {
      const main: ModelLane = { id: family, family, kind: "main", variants };
      this.lanes.push(main);

      const fast = variants.filter((v) => parseCursorModelId(v.id).fast);
      if (fast.length > 0) {
        this.lanes.push({
          id: `${family}-fast`,
          family,
          kind: "fast",
          variants: fast,
        });
      }

      const plain = variants.filter((v) => {
        const parsed = parseCursorModelId(v.id);
        return !parsed.thinking && !parsed.fast;
      });
      const hasThinking = variants.some(
        (v) => parseCursorModelId(v.id).thinking,
      );
      if (hasThinking && plain.length > 0) {
        const reachedByMain = this.reachableFrom(main);
        if (plain.some((v) => !reachedByMain.has(v.id))) {
          this.lanes.push({
            id: `${family}-no-thinking`,
            family,
            kind: "no-thinking",
            variants: plain,
          });
        }
      }
    }
    for (const lane of this.lanes) this.byId.set(lane.id, lane);
  }

  /** The Cursor CLI model id for a Pi model id and thinking level. */
  toCursorId(piModelId: string, reasoning?: string): string {
    const lane = this.byId.get(piModelId);
    if (lane) return pickFrom(lane.variants, lane.family, reasoning);
    const family = resolveFamily(piModelId);
    const main = this.byId.get(family);
    return pickFrom(main?.variants ?? [], family, reasoning);
  }

  /** The models to register with Pi: one per lane. */
  providerModels(): ProviderModel[] {
    return this.lanes.map((lane) => this.modelFor(lane));
  }

  /** Variants that no registered model can select at any thinking level Pi offers for it. */
  unreachable(): CursorModelDef[] {
    const reached = new Set<string>();
    for (const lane of this.lanes) {
      for (const id of this.reachableFrom(lane)) reached.add(id);
    }
    return this.defs.filter((def) => !reached.has(def.id));
  }

  private reachableFrom(lane: ModelLane): Set<string> {
    const reached = new Set<string>();
    for (const level of offeredLevels(this.modelFor(lane))) {
      reached.add(pickFrom(lane.variants, lane.family, level));
    }
    return reached;
  }

  private modelFor(lane: ModelLane): ProviderModel {
    const { variants } = lane;
    const defaultId = pickFrom(variants, lane.family, undefined, true);
    const defaultDef = variants.find((v) => v.id === defaultId) ?? variants[0];
    const hasThinking = variants.some((v) => parseCursorModelId(v.id).thinking);
    const effortCount = new Set(
      variants.map((v) => parseCursorModelId(v.id).effort).filter(Boolean),
    ).size;
    const attrs = inferAttrs(defaultDef.id);
    const thinkingLevelMap = thinkingLevelMapFor(variants);

    return {
      id: lane.id,
      name: `${familyDisplayName(defaultDef.name)}${LANE_SUFFIX[lane.kind]} (Cursor)`,
      reasoning: hasThinking || effortCount > 1 || attrs.reasoning,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: Math.min(
        attrs.contextWindow,
        PRICE_STEP_WINDOWS[lane.family] ?? Number.POSITIVE_INFINITY,
      ),
      maxTokens: attrs.maxTokens,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    };
  }
}

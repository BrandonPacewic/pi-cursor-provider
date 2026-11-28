/**
 * Proxy tools that make Cursor's tool calls show as ordinary Pi tool rows.
 *
 * The provider puts a `toolCall` block on its assistant message for every tool Cursor ran, using
 * a proxy tool name from `cursor-tools.ts`. Pi then "executes" each one. These tools do not run
 * anything: they return the result Cursor already reported, and `terminate` tells Pi not to call
 * the model again for it. Their renderers are Pi's own, so a bash call looks like a bash call.
 *
 * The proxies are active only while a Cursor model is selected, so no other model is offered them.
 */

import { Type } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  generateDiffString,
  keyHint,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  CURSOR_TOOL,
  CURSOR_TOOL_NAMES,
  type CursorToolName,
  isCursorToolName,
  type ToolResultStore,
  toolResults,
} from "./cursor-tools.ts";

/** Diffs in the format Pi's edit row draws. */
export function piDiff(
  before: string,
  after: string,
): { diff: string; firstChangedLine?: number } {
  return generateDiffString(before, after);
}

type Renderers = Pick<ToolDefinition, "renderCall" | "renderResult">;
type RenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

/** The arguments are checked against this before Pi runs a tool, so it must accept all of them. */
function anyArguments(...strings: string[]) {
  return Type.Object(
    Object.fromEntries(
      strings.map((name) => [name, Type.Optional(Type.String())]),
    ),
    { additionalProperties: true },
  );
}

function resultText(result: {
  content: Array<{ type: string; text?: string }>;
}): string {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

/** Output under a row's title: a few lines, and a hint to expand the rest. */
function renderOutput(
  result: { content: Array<{ type: string; text?: string }> },
  expanded: boolean,
  isError: boolean,
  theme: Theme,
  previewLines: number,
  lastComponent: unknown,
): Text {
  const component =
    lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
  const output = resultText(result);
  const lines = output ? output.split("\n") : [];
  if (lines.length === 0) {
    component.setText("");
    return component;
  }
  const shown = expanded ? lines : lines.slice(0, previewLines);
  const color = isError ? ("error" as const) : ("toolOutput" as const);
  let body = `\n${shown.map((line) => theme.fg(color, line)).join("\n")}`;
  if (lines.length > shown.length) {
    body += `\n${theme.fg("muted", `... (${lines.length - shown.length} more lines, ${keyHint("app.tools.expand", "to expand")})`)}`;
  }
  component.setText(body);
  return component;
}

function titledCall(
  title: string,
  detail: string,
  theme: Theme,
  lastComponent: unknown,
): Text {
  const component =
    lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
  const suffix = detail ? ` ${theme.fg("accent", detail)}` : "";
  component.setText(`${theme.fg("toolTitle", theme.bold(title))}${suffix}`);
  return component;
}

function builtIn(
  definition: ToolDefinition,
  adjust?: (renderers: Renderers) => Renderers,
): Renderers {
  const renderers: Renderers = {
    renderCall: definition.renderCall,
    renderResult: definition.renderResult,
  };
  return adjust ? adjust(renderers) : renderers;
}

function shortPath(path: unknown): string {
  return typeof path === "string" ? path : "";
}

interface ProxySpec {
  name: CursorToolName;
  label: string;
  description: string;
  fields: string[];
  renderers: Renderers;
}

function proxySpecs(cwd: string): ProxySpec[] {
  const cast = (definition: unknown) => definition as ToolDefinition;
  return [
    {
      name: CURSOR_TOOL.bash,
      label: "bash",
      description: "Shows a shell command Cursor ran.",
      fields: ["command"],
      renderers: builtIn(cast(createBashToolDefinition(cwd)), (base) => ({
        renderCall: base.renderCall,
        // Pi times a row from when it started to when its result arrived. For a replay that is
        // nothing, so use the time Cursor reported.
        renderResult(result, options, theme, context) {
          const elapsed = (
            result.details as { cursorElapsedMs?: unknown } | undefined
          )?.cursorElapsedMs;
          if (typeof elapsed === "number" && !options.isPartial) {
            const state = context.state as {
              startedAt?: number;
              endedAt?: number;
            };
            state.endedAt ??= Date.now();
            state.startedAt = state.endedAt - elapsed;
          }
          return base.renderResult?.(
            result,
            options,
            theme,
            context,
          ) as ReturnType<NonNullable<Renderers["renderResult"]>>;
        },
      })),
    },
    {
      name: CURSOR_TOOL.read,
      label: "read",
      description: "Shows a file Cursor read.",
      fields: ["path"],
      renderers: builtIn(cast(createReadToolDefinition(cwd))),
    },
    {
      name: CURSOR_TOOL.write,
      label: "write",
      description: "Shows a file Cursor created.",
      fields: ["path", "content"],
      renderers: builtIn(cast(createWriteToolDefinition(cwd))),
    },
    {
      name: CURSOR_TOOL.edit,
      label: "edit",
      description: "Shows a change Cursor made to a file.",
      fields: ["path"],
      renderers: builtIn(cast(createEditToolDefinition(cwd))),
    },
    {
      name: CURSOR_TOOL.find,
      label: "find",
      description: "Shows a file search Cursor ran.",
      fields: ["pattern", "path"],
      renderers: builtIn(cast(createFindToolDefinition(cwd))),
    },
    {
      name: CURSOR_TOOL.grep,
      label: "grep",
      description: "Shows a text search Cursor ran.",
      fields: ["pattern", "path", "glob"],
      renderers: builtIn(cast(createGrepToolDefinition(cwd))),
    },
    {
      name: CURSOR_TOOL.ls,
      label: "ls",
      description: "Shows a directory listing Cursor read.",
      fields: ["path"],
      renderers: builtIn(cast(createLsToolDefinition(cwd))),
    },
    {
      name: CURSOR_TOOL.delete,
      label: "delete",
      description: "Shows a file Cursor deleted.",
      fields: ["path"],
      renderers: {
        renderCall: (args, theme, context: RenderContext) =>
          titledCall(
            "delete",
            shortPath((args as { path?: unknown }).path),
            theme,
            context.lastComponent,
          ),
        renderResult: (result, options, theme, context: RenderContext) =>
          renderOutput(
            result,
            options.expanded,
            context.isError,
            theme,
            3,
            context.lastComponent,
          ),
      },
    },
    {
      name: CURSOR_TOOL.other,
      label: "cursor",
      description: "Shows a tool call Cursor made.",
      fields: ["tool", "summary"],
      renderers: {
        renderCall: (args, theme, context: RenderContext) => {
          const { tool, summary } = args as {
            tool?: unknown;
            summary?: unknown;
          };
          return titledCall(
            typeof tool === "string" && tool ? tool : "cursor",
            typeof summary === "string" ? summary : "",
            theme,
            context.lastComponent,
          );
        },
        renderResult: (result, options, theme, context: RenderContext) =>
          renderOutput(
            result,
            options.expanded,
            context.isError,
            theme,
            8,
            context.lastComponent,
          ),
      },
    },
  ];
}

/**
 * Register the proxy tools and keep them active only while a Cursor model is selected.
 * `store` holds the results the provider captured; it defaults to the provider's own.
 */
export function registerCursorToolRows(
  pi: ExtensionAPI,
  store: ToolResultStore = toolResults,
): void {
  for (const spec of proxySpecs(process.cwd())) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: anyArguments(...spec.fields),
      renderCall: spec.renderers.renderCall,
      renderResult: spec.renderers.renderResult,
      async execute(toolCallId) {
        const held = store.take(toolCallId);
        // Always terminate: without it Pi would call the model again to look at this result,
        // and the model is Cursor, which would run the whole request a second time.
        return {
          content: [
            {
              type: "text" as const,
              text:
                held?.text ?? "Cursor reported no result for this tool call.",
            },
          ],
          details: {
            ...held?.details,
            cursorFailed: held ? held.isError : true,
          },
          terminate: true,
        };
      },
    });
  }

  // A failed Cursor call still has to terminate, so it cannot throw; mark it as an error here.
  pi.on("tool_result", async (event) => {
    if (!isCursorToolName(event.toolName)) return undefined;
    const failed = (event.details as { cursorFailed?: unknown } | undefined)
      ?.cursorFailed;
    return failed === true ? { isError: true } : undefined;
  });

  const sync = (provider: string | undefined) => {
    const active = pi.getActiveTools();
    const others = active.filter((name) => !isCursorToolName(name));
    const wanted =
      provider === "cursor" ? [...others, ...CURSOR_TOOL_NAMES] : others;
    const same =
      wanted.length === active.length &&
      wanted.every((name) => active.includes(name));
    if (!same) pi.setActiveTools(wanted);
  };
  pi.on("session_start", async (_event, ctx) => sync(ctx.model?.provider));
  pi.on("model_select", async (event) => sync(event.model.provider));
}

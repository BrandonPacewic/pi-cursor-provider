/**
 * Pi system prompt for Cursor.
 *
 * Since Pi 0.86.0 a provider no longer receives `context.systemPrompt`: the prompt travels as
 * structured system messages (a base `content` plus named `sections`). Pi's default prompt
 * carries five groups of text:
 *
 *   preamble, tools, rules, docs   Pi's own identity and its read/bash/edit/write tool text
 *   project_context                AGENTS.md files (global and project)
 *   skills                         the skill list, with the path of each SKILL.md
 *   cwd                            the working directory
 *
 * Cursor's agent has its own tools (Shell, Read, Edit, Write, ...), so the first group is wrong
 * for it and is dropped. The rest is about the user and the project, and is forwarded.
 *
 * Filtering is by section name. A section Pi adds later passes through, so a rename in Pi can
 * only cause Cursor to receive more text, never less.
 *
 * `CURSOR_PI_SYSTEM_PROMPT` chooses the mode: `filtered` (default), `full` or `off`.
 */

import type { Context, Message } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

export type SystemPromptMode = "filtered" | "full" | "off";

/** Sections that describe Pi's own tools and identity. */
export const PI_ONLY_SECTIONS: readonly string[] = [
  "preamble",
  "tools",
  "rules",
  "docs",
];

export const CURSOR_PROMPT_NOTE =
  "These instructions come from Pi, the harness hosting this session. Pi's own tools " +
  "(read, bash, edit, write) are not available here: where an instruction names one of " +
  "them, use your own equivalent tool (Read, Shell, Edit, Write).";

export function systemPromptMode(
  value = process.env["CURSOR_PI_SYSTEM_PROMPT"],
): SystemPromptMode {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "off" || normalized === "full") return normalized;
  return "filtered";
}

type SectionedSystemMessage = {
  content: string | Array<{ type: "text"; text: string }>;
  sections?: Record<string, string | null>;
};

function contentText(content: SectionedSystemMessage["content"]): string {
  return typeof content === "string"
    ? content
    : content.map((part) => part.text).join("\n");
}

/** The text of the leading system prompt after replaying every system message in the transcript. */
function currentPromptParts(
  context: Context,
): { base: string; sections: Array<[string, string]> } | undefined {
  const messages = context.messages as Message[];
  if (messages.some((message) => message.role === "system")) {
    const head = getCurrentSystemMessage(messages) as
      | SectionedSystemMessage
      | undefined;
    if (!head) return undefined;
    return {
      base: contentText(head.content),
      sections: Object.entries(head.sections ?? {}).filter(
        (entry): entry is [string, string] => entry[1] !== null,
      ),
    };
  }
  // Older Pi versions pass the prompt as a plain field.
  return context.systemPrompt
    ? { base: context.systemPrompt, sections: [] }
    : undefined;
}

/**
 * The text to send Cursor as its `[System]` block, or undefined when there is nothing to send
 * or the mode is `off`.
 */
export function cursorSystemPrompt(
  context: Context,
  mode: SystemPromptMode = systemPromptMode(),
): string | undefined {
  if (mode === "off") return undefined;
  const parts = currentPromptParts(context);
  if (!parts) return undefined;

  const sections =
    mode === "full"
      ? parts.sections
      : parts.sections.filter(([name]) => !PI_ONLY_SECTIONS.includes(name));
  // A legacy plain-string prompt has no sections to tell apart, so it is forwarded whole.
  const body = [parts.base, ...sections.map(([, text]) => text)]
    .filter((text) => text.trim().length > 0)
    .join("\n\n");
  return body.trim() ? `${CURSOR_PROMPT_NOTE}\n\n${body}` : undefined;
}

<div align="center">
  <img src="logo.png" alt="Pi Cursor Provider" width="400" />

  **English** | [简体中文](README.zh-CN.md)
</div>

# pi-cursor-provider

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js ≥20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![Pi package](https://img.shields.io/badge/pi-package-00b4d8.svg)](https://github.com/badlogic/pi-mono)
[![Cursor](https://img.shields.io/badge/Cursor-AI_IDE-000000?logo=cursor&logoColor=white)](https://cursor.com)

A [Pi Coding Agent](https://github.com/badlogic/pi-mono) custom provider that routes model requests through the **Cursor Agent CLI**, enabling you to use any model available on your Cursor subscription — Claude (Opus, Sonnet), GPT, Gemini, Grok, and more — from inside Pi.

No separate API keys are needed for the models themselves. Authentication is handled by the Cursor CLI using your existing Cursor account.

Published as [`@jiah-liu/pi-cursor-provider`](https://www.npmjs.com/package/@jiah-liu/pi-cursor-provider), a fork of [`@netandreus/pi-cursor-provider`](https://github.com/netandreus/pi-cursor-provider).

![Pi with Cursor Agent — Auto model](pi-cursor-provider.jpg)

---

## Contents
- [pi-cursor-provider](#pi-cursor-provider)
  - [Contents](#contents)
  - [Prerequisites](#prerequisites)
  - [Installation](#installation)
    - [Option A — Install from npm (recommended)](#option-a--install-from-npm-recommended)
    - [Option B — Install from source](#option-b--install-from-source)
    - [Option C — Try without installing](#option-c--try-without-installing)
  - [Uninstall](#uninstall)
    - [Option A — Installed from npm (recommended)](#option-a--installed-from-npm-recommended)
    - [Option B — Installed from source](#option-b--installed-from-source)
  - [Authentication](#authentication)
    - [First-time setup](#first-time-setup)
    - [Auth commands inside Pi](#auth-commands-inside-pi)
    - [Verify auth](#verify-auth)
  - [Usage](#usage)
  - [Available models](#available-models)
    - [Model synchronization](#model-synchronization)
    - [Model reference table](#model-reference-table)
  - [Configuration](#configuration)
  - [How it works](#how-it-works)
  - [Tool calls](#tool-calls)
  - [Installing and enabling MCP tools in Cursor Agent for Pi](#installing-and-enabling-mcp-tools-in-cursor-agent-for-pi)
  - [Image input](#image-input)
  - [Limitations](#limitations)
  - [Troubleshooting](#troubleshooting)
  - [References](#references)
  - [License](#license)


---

## Prerequisites

| Requirement | Details |
|---|---|
| [Pi Coding Agent](https://github.com/badlogic/pi-mono) | `npm install -g @earendil-works/pi-coding-agent` (v0.86.0+) |
| [Cursor Agent CLI](https://cursor.com/docs/cli/overview) | Installed and on `PATH` (or `CURSOR_AGENT_PATH`). Tested with CLI `2026.08.11`. |
| Cursor account | Free or paid; available models depend on your subscription |

---

## Installation

### Option A — Install from npm (recommended)

```bash
pi install npm:@jiah-liu/pi-cursor-provider
```

Or for project-local install:

```bash
pi install npm:@jiah-liu/pi-cursor-provider -l
```

### Option B — Install from source

From the repository root:

```bash
git clone https://github.com/jiah-liu/pi-cursor-provider.git
cd pi-cursor-provider
pi install .
```

### Option C — Try without installing

```bash
pi -e npm:@jiah-liu/pi-cursor-provider
```

## Uninstall

### Option A — Installed from npm (recommended)
```bash
pi remove npm:@jiah-liu/pi-cursor-provider
```

### Option B — Installed from source
```bash
# You can find installed path right after running "pi"
pi remove ~/sandbox/pi-cursor-provider
```
---

## Authentication

The provider delegates authentication entirely to the Cursor CLI. Your Cursor credentials are stored and managed by the CLI itself (`~/.cursor/`).

Pi 0.77+ no longer requires `CURSOR_API_KEY` to be set for this provider: `agent login` is enough. Set `CURSOR_API_KEY` only if you want to pass a dashboard key into the CLI.

### First-time setup

```bash
# Option 1 — Interactive browser-based login (recommended)
agent login

# Option 2 — API key
export CURSOR_API_KEY=your_cursor_api_key
```

If `CURSOR_API_KEY` is set it is inherited by every `agent` subprocess without exposing it in command-line arguments.

### Auth commands inside Pi

After loading the extension you can manage auth without leaving Pi. These commands appear in the command palette (e.g. when you type `/cur`):

| Command | Description |
|---|---|
| `/cursor-login` | Log in to Cursor (runs `agent login`) |
| `/cursor-status` | Show Cursor authentication status (runs `agent status`) |
| `/cursor-logout` | Log out of Cursor (runs `agent logout`) |
| `/cursor-permissions` | Choose workspace trust and write access for this Pi process |
| `/cursor-models` | Run `agent models` again and refresh the model list without restarting Pi |

When a Cursor model is selected without `CURSOR_AGENT_TRUST=1`, interactive Pi prompts for workspace permissions before the first request. The choice updates the current Pi process only; use the environment variables below for a persistent default.

### Verify auth

```bash
agent status
# or inside Pi:
# /cursor-status
```

Expected output when authenticated:
```
 ✓ Logged in as you@example.com
```

---

## Usage

After loading the extension, select a Cursor model with the `/model` command:

```
/model cursor/auto
/model cursor/composer-2.5
/model cursor/claude-opus-4-8
/model cursor/gpt-5.5
/model cursor/gemini-3.1-pro
```

You can also specify the model on the command line:

```bash
pi -e npm:@jiah-liu/pi-cursor-provider --provider cursor --model auto
```

Or pipe a prompt non-interactively:

```bash
echo "Explain the main function in this file" | \
  pi -e npm:@jiah-liu/pi-cursor-provider --provider cursor --model claude-opus-4-8
```

---

## Available models

At startup the extension runs `agent models` to discover the **account-specific** model list from your Cursor subscription. The list is cached for the lifetime of the Pi session.

### Model synchronization

New Cursor models are picked up automatically when Pi starts. In an existing interactive session, run `/cursor-models` to refresh them. This requires the installed Cursor Agent CLI and your account to expose the model through `agent models`; updating this npm package is normally unnecessary.

Cursor lists one id per variant, and a variant is a point on three axes: effort (none, low, medium, high, xhigh, max), thinking (on or off) and speed (fast). The provider registers one Pi model per **lane** so that every variant can be chosen:

| Lane | Pi model id | What it holds |
|---|---|---|
| main | `<family>` | Every variant of the family. Pi's thinking level picks the effort and whether thinking is on. |
| fast | `<family>-fast` | Only the `-fast` variants of the family. |
| no-thinking | `<family>-no-thinking` | The non-thinking effort ladder, for a family that also has thinking variants and whose main lane cannot reach it. |

For example `claude-opus-5-5-high-fast` is `cursor/claude-opus-5-5-fast` at thinking level `high`. Fast and no-thinking lanes have `Fast` or `No Thinking` in their name, so `/model` shows what each one is. Old ids such as `claude-sonnet-4-6` still resolve to the current family.

If a variant cannot be reached by any lane, Pi shows a warning at startup and `/cursor-models` reports it, so a new Cursor naming scheme is noticed instead of silently missing a model.

If discovery fails (the CLI is not installed, not authenticated, or times out), only the built-in `auto` fallback is registered, Pi shows a warning with the reason, and `/cursor-models` tries again.

To see the models currently available to your account:

```bash
agent models
```

Models with thinking or multiple effort variants are marked as reasoning models in Pi. The CLI does not expose token limits, so unknown models use conservative 200k / 32k defaults.

### Model reference table

Every family `agent models` listed for Cursor CLI 2026.12.15. Use the **Family ID** with `/model cursor/<id>`, and the ids in **Other lanes** for the fast and no-thinking variants. **Cursor effort levels** are the levels Cursor lists; `xhigh` and `max` appear in Pi only where Cursor lists them. Where Cursor lists no `none` level, Pi's `off` selects a non-thinking default, usually `medium`. The live list for your account comes from `agent models`.

| Family ID | Cursor effort levels | Other lanes | Name |
|---|---|---|---|
| `auto` | n/a | n/a | Auto |
| `gpt-5.3-codex` | low, medium, high, xhigh | n/a | Codex 5.3 |
| `gpt-5.2` | low, medium, high, xhigh | n/a | GPT-5.2 |
| `composer-2.5` | n/a | `composer-2.5-fast` | Composer 2.5 |
| `claude-opus-5` | low, medium, high (thinking) | `claude-opus-5-no-thinking` | Claude Opus 5 1M |
| `gpt-5.6-sol` | none, low, medium, high | n/a | GPT-5.6 Sol 1M |
| `claude-sonnet-5` | low, medium, high, xhigh, max (thinking) | `claude-sonnet-5-no-thinking` | Claude Sonnet 5 1M |
| `gpt-5.6-luna` | none, low, medium, high, xhigh, max | n/a | GPT-5.6 Luna 1M |
| `claude-opus-5-5` | low, medium, high | `claude-opus-5-5-fast` | Claude Opus 5.5 1M |
| `claude-opus-4-8` | low, medium, high, xhigh, max (thinking) | `claude-opus-4-8-no-thinking` | Claude Opus 4.8 1M |
| `gemini-4-neon` | low, medium, high, xhigh | n/a | Gemini Neon |
| `gpt-6.2-sol` | low, medium, high, xhigh, max | `gpt-6.2-sol-fast` | GPT-6.2 Sol |
| `gpt-6.1-sol` | low, medium, high, xhigh, max | `gpt-6.1-sol-fast` | GPT-6.1 Sol |
| `gpt-6-sol` | none, low, medium, high, xhigh, max | `gpt-6-sol-fast` | GPT-6 Sol |
| `gemini-4-carbon` | low, medium, high | n/a | Gemini Carbon |
| `gemini-4-hydrogen` | low, medium, high, xhigh | n/a | Gemini Hydrogen |
| `gpt-5.5` | none, low, medium, high, xhigh | n/a | GPT-5.5 1M |
| `gemini-3.8-flash` | low, medium, high | n/a | Gemini 3.8 Flash |
| `gpt-6.1-terra` | none, low, medium, high, xhigh, max | `gpt-6.1-terra-fast` | GPT-6.1 Terra |
| `gpt-5.6-terra` | none, low, medium, high | n/a | GPT-5.6 Terra 1M |
| `claude-sonnet-5-5` | low, medium, high, xhigh, max | n/a | Claude Sonnet 5.5 |
| `claude-4.6-sonnet` | low, medium, high, max (thinking) | `claude-4.6-sonnet-no-thinking` | Claude Sonnet 4.6 1M |
| `gpt-5.4` | none, low, medium, high, xhigh | n/a | GPT-5.4 1M |
| `gpt-6-luna` | none, low, medium, high, xhigh, max | `gpt-6-luna-fast` | GPT-6 Luna |
| `gpt-5.4-mini` | none, low, medium, high, xhigh | n/a | GPT-5.4 Mini |
| `gpt-5.4-nano` | none, low, medium, high, xhigh | n/a | GPT-5.4 Nano |
| `claude-haiku-5-5` | low, medium, high, xhigh, max (thinking) | `claude-haiku-5-5-no-thinking` | Claude Haiku 5.5 |
| `gpt-5.1` | low, medium, high | n/a | GPT-5.1 |
| `gemini-3.5-flash` | n/a | n/a | Gemini 3.5 Flash |
| `glm-5p3` | low, high, max | n/a | GLM 5.3 |
| `glm-5p3-flash` | low, high, max | n/a | GLM 5.3 Flash |

---

## Configuration

| Environment variable | Default | Description |
|---|---|---|
| `CURSOR_AGENT_PATH` | `agent` | Full path to the Cursor Agent CLI binary. |
| `AGENT_PATH` | `agent` | Fallback if `CURSOR_AGENT_PATH` is not set. |
| `CURSOR_API_KEY` | *(none)* | Cursor API key inherited by the CLI process. |
| `CURSOR_AGENT_FORCE` | *(disabled)* | Set to `1` to pass `--force`, allowing writes in print mode. Can also be changed with `/cursor-permissions`. |
| `CURSOR_AGENT_TRUST` | *(disabled)* | Set to `1` to pass `--trust --approve-mcps`. Interactive Pi prompts when needed; `/cursor-permissions` changes it again. |
| `CURSOR_AGENT_TIMEOUT_MS` | `600000` | Maximum duration of one CLI request; values below 1000 are ignored. |
| `CURSOR_AGENT_DISCOVERY_TIMEOUT_MS` | `15000` | Maximum duration of `agent models`; values below 1000 are ignored. |
| `CURSOR_PI_SYSTEM_PROMPT` | `filtered` | What Pi's system prompt becomes for Cursor: `filtered` sends project instructions (AGENTS.md), skills and the working directory but not Pi's own tool text; `full` sends everything; `off` sends nothing. |

Example:

```bash
export CURSOR_AGENT_PATH=$HOME/.local/bin/agent
pi -e npm:@jiah-liu/pi-cursor-provider --provider cursor --model auto
```

---

## How it works

Each Pi turn spawns a Cursor Agent CLI subprocess:

```
agent --print --output-format stream-json --stream-partial-output \
  --model <id> --workspace <cwd>
# CURSOR_AGENT_FORCE=1 adds --force; CURSOR_AGENT_TRUST=1 adds --trust --approve-mcps
# CURSOR_AGENT_TIMEOUT_MS sets a per-request timeout (default: 600000)
```

The prompt is written to **stdin** (not argv) so long sessions do not hit Linux `MAX_ARG_STRLEN` / `E2BIG`. The CLI's NDJSON stdout is read line-by-line; streaming `assistant` deltas are mapped to Pi `text_*` events, `thinking` events to `thinking_*` events, and `tool_call` events to Pi tool rows (see [Tool calls](#tool-calls)). Duplicate buffered flushes (`model_call_id` / final flush without `timestamp_ms`) are skipped; growing text snapshots are converted to suffixes.

- **Multi-turn context**: The first request serialises the full Pi history as a prefixed transcript (`[User] / [Assistant] / [Tool result]`). Later requests resume the returned Cursor chat with `--resume <session_id>` and send only what that chat has not seen: every user message since the last answer and, when Pi retries a run that failed part way, the steps it had taken. The chat ID is stored with its workspace in the Pi session and is discarded after compaction, tree navigation, forking, or a workspace mismatch. If resume fails before producing text, the provider rebuilds the chat once from the full Pi context.
- **Safety defaults**: writes and MCP auto-approval are disabled. Set `CURSOR_AGENT_FORCE=1` to allow writes, and `CURSOR_AGENT_TRUST=1` to trust the workspace and approve MCP tools.
- **Token usage**: Cursor CLI does not expose token counts; usage is reported as 0.
- **Cost tracking**: Models are registered with `cost: 0` since billing goes through your Cursor subscription.

---

## Tool calls

Cursor runs its own tools (Shell, Read, Edit, Grep, Glob, and so on). The provider shows each one as an ordinary Pi tool row, drawn by Pi's own renderers, so a shell command looks like a bash call and a file change like an edit with a diff. Cursor's reasoning shows as Pi thinking.

How it works:

- One Cursor process answers a prompt with several model calls and runs its tools between them. Each of those rounds is a Pi message of its own, followed by its tool results, so reasoning, commentary, tool rows and the final answer show in the order they happened. The process keeps running between Pi's messages.
- Each Cursor tool call becomes a `toolCall` block on its round's message, using one of the proxy tools `cursor_bash`, `cursor_read`, `cursor_write`, `cursor_edit`, `cursor_find`, `cursor_grep`, `cursor_ls`, `cursor_delete` or `cursor_tool`.
- Cursor runs the tool itself. The proxy tools do nothing but wait for the result Cursor reports and return it. Pi never runs the work a second time.
- A command that failed is shown as a failed row. A call that never finished shows that Cursor ended before it did.
- A file Cursor created is a `write` row, a file it changed is an `edit` row with a diff. Output over Pi's usual limits is cut the way Pi cuts it.
- The proxy tools are active only while a Cursor model is selected, so no other model is offered them.
- Cursor's internal tool discovery (`getMcpTools`) is not shown.

| Cursor tool call | Pi row |
|---|---|
| `shellToolCall` | bash |
| `readToolCall` | read |
| `editToolCall` | write (new file) or edit (changed file) |
| `globToolCall` | find |
| `grepToolCall` | grep |
| `lsToolCall` | ls |
| `deleteToolCall` | delete |
| `function`, `webFetchToolCall`, `webSearchToolCall`, and any other | one line with the tool name and its main argument |

Limits to know about:

- Cursor cannot take a message in the middle of a run. Text you send while it works is queued as a follow-up and goes to Cursor when the run ends.
- Switching to another provider's model during a run stops Cursor at the end of the round, and the new model goes on from there. Switching to another Cursor model takes effect with the next prompt.
- Only the last message of a run carries token usage, because Cursor reports it once per run.
- When a whole transcript is replayed to Cursor (a new chat, or after compaction), tool calls are included and the output of Cursor's own tools is cut to 2,000 characters.

---

## Installing and enabling MCP tools in Cursor Agent for Pi

To use Pi-related MCP tools (e.g. `pi-auto`) when the Cursor Agent runs on behalf of Pi, connect the MCP server, enable it for the agent, and allow its tools in the CLI config.

### 1. Connect MCP server to agent

Add the server to `~/.cursor/mcp.json`. Example for `pi-auto`:

```bash
cat ~/.cursor/mcp.json
```

```json
{
  "mcpServers": {
    "pi-auto": {
      "command": "pi-auto-mcp",
      "lifecycle": "keep-alive",
      "directTools": true
    }
  }
}
```

### 2. Enable the MCP server

List MCP servers; new ones need approval:

```bash
agent mcp list
```

Example output:
```
pi-auto: not loaded (needs approval)
```

Enable and approve the server:

```bash
agent mcp enable pi-auto
```

Example output:
```
✓ Enabled and approved MCP server: pi-auto
```

Verify tools are available:

```bash
agent mcp list-tools pi-auto
```

Example output:
```
Tools for pi-auto (8):
- pi_get_priority ()
- pi_get_provider (scope, projectPath)
- pi_get_strategy ()
- pi_get_usage (period)
- pi_set_priority (priority)
- pi_set_provider (provider, model, scope, projectPath)
- pi_set_strategy (strategy)
- pi_suggest_provider (period)
```

### 3. Allow tools from this MCP

Ensure `~/.cursor/cli-config.json` allows the MCP tools. For example:

```json
"permissions": {
  "allow": [
    "Shell(ls)",
    "Mcp(pi-auto:*)"
  ],
  "deny": []
}
```

`Mcp(pi-auto:*)` lets the agent use any tool from the `pi-auto` server.

---

## Image input

The Cursor Agent CLI reads images from file paths in the prompt. When Pi messages contain images:

- If the block already has a filesystem `path`, that path is passed through.
- Otherwise the provider writes the image bytes to a temp file and includes the path in the prompt.

Models are registered with `input: ["text", "image"]`. Temp files are deleted when the turn finishes.

---

## Limitations

- The initial history is serialised as plain text, so existing structured tool calls and thinking blocks are not preserved when starting or rebuilding a Cursor chat.
- Token usage is always reported as 0 (the Cursor CLI does not expose token counts).

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `spawn agent ENOENT` | `agent` binary not on PATH | Set `CURSOR_AGENT_PATH=/path/to/agent` |
| `Workspace Trust Required` | Cursor CLI has not trusted the current directory | Choose an option in the automatic prompt or run `/cursor-permissions` |
| Empty response / hangs | Not logged in to Cursor, or print mode waiting for approvals | Run `agent login` or set `CURSOR_API_KEY`; enable only the required `CURSOR_AGENT_FORCE=1` / `CURSOR_AGENT_TRUST=1` flags. Increase `CURSOR_AGENT_TIMEOUT_MS` only for known long-running work. |
| `No API key found for cursor` | Pi 0.77+ used to require `CURSOR_API_KEY` | Upgrade this provider to 0.2.0+; `agent login` is enough. |
| `spawn E2BIG` | Old provider put the prompt in argv | Upgrade this provider; prompts now go on stdin. |
| `No models available` | Cursor CLI cannot reach the API | Check internet connection and `agent status` |
| Error on a specific model | Model not in your subscription | Run `agent models` to see available models |
| NDJSON parse errors | Unexpected CLI output | Check stderr; update Cursor Agent CLI |

---

## References

- [Cursor Agent CLI — Overview](https://cursor.com/docs/cli/overview)
- [Pi](https://pi.dev/)

---

## License

[MIT](LICENSE)

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Tool calls**: Cursor's tool calls are Pi tool rows (`toolCall` blocks with proxy tools and Pi's own renderers) instead of text in a thinking block, and Cursor's `thinking` events are Pi thinking. The full output of each call is no longer dumped into the message.
- **Models**: one Pi model per lane (`<family>`, `<family>-fast`, `<family>-no-thinking`) so every variant `agent models` lists can be chosen.
- **System prompt**: Pi 0.86 sends the prompt as structured sections. Project instructions, skills and the working directory reach Cursor again, without Pi's own tool text (`CURSOR_PI_SYSTEM_PROMPT` selects `filtered`, `full` or `off`).
- **Packages**: `@earendil-works` scope; Pi packages are optional peer dependencies.

### Added

- `/cursor-models` refreshes the model list; a warning says when discovery failed or a variant cannot be selected.
- `CURSOR_AGENT_DISCOVERY_TIMEOUT_MS`.

### Fixed

- Reasoning, commentary, tool rows and the final answer show in the order they happened. Each round of a Cursor run is a Pi message of its own instead of the whole run being one message, which Pi drew with all text above all tool rows.
- Every message queued during a run reaches Cursor. A resumed chat was sent only the last one.
- Aborting before Cursor starts no longer starts it.
- A fast lane's `off` level selects the `none` fast variant (`gpt-6-sol-none-fast`, `gpt-6-luna-none-fast`, `gpt-6.1-terra-none-fast`) instead of leaving it unreachable.

## [0.3.0]

### Changed

- **Safety**: `--force`, `--trust`, and `--approve-mcps` are now opt-in through `CURSOR_AGENT_FORCE=1` and `CURSOR_AGENT_TRUST=1`.
- **Model fallback**: when discovery fails, only `auto` is registered; unknown models use conservative context and output limits.
- **API key handling**: `CURSOR_API_KEY` is inherited by the CLI instead of appearing in process arguments.

### Added

- **Request timeout**: `CURSOR_AGENT_TIMEOUT_MS` limits a CLI request (default: 10 minutes).
- **Regression tests and CI**: Node 20-compatible tests cover safe CLI flags, failures after partial output, and timeouts.

## [0.2.1]

### Changed

- **Display**: Cursor tool calls render as Pi thinking traces (not inline `⏳` lines in the answer). Assistant text is split around tools. Snapshot assistant events are de-duplicated into deltas.

## [0.2.0]

### Added

- **Cursor CLI 2026.08 compatibility**: `--stream-partial-output` for token-level streaming (duplicate buffered flushes are skipped), `--force` so print mode applies edits, and `--approve-mcps`.
- **Image input**: Pi image blocks are written to temp files and passed as paths the CLI can read.
- **Model families**: `agent models` variants (effort / thinking / fast) are grouped into one Pi model per family. Reasoning level selects the matching CLI id. Fallback list updated for CLI `2026.08.11`.
- **MCP `function` tool calls**: generic `tool_call.function` events are shown by name.

### Fixed

- **Linux `E2BIG`**: the print prompt is delivered on stdin instead of argv, so long sessions and Pi auto-compaction no longer fail at `MAX_ARG_STRLEN` (131072).
- **Pi 0.77+ `No API key found for cursor`**: `registerProvider` uses a literal placeholder `apiKey` so models appear after `agent login` without exporting `CURSOR_API_KEY`.

### Changed

- Default print invocation includes `--force`. Set `CURSOR_AGENT_FORCE=0` to opt out.
- Published as `@jiah-liu/pi-cursor-provider` (fork of `@netandreus/pi-cursor-provider`).

## [0.1.2]

### Added

- **Duration and TTFT**: Assistant messages now include optional `duration` (total turn time) and `ttft` (time to first token) for display or logging.
- **Canonical model ID mapping**: You can select models by canonical IDs (e.g. `claude-sonnet-4-5`). When Pi provides a reasoning/thinking level, the provider resolves to the correct CLI model (e.g. thinking variant). Unmapped model IDs continue to work as before.
- **README model reference table**: Documented available models in a single table (Canonical ID, CLI model ID, Name, Reasoning) and noted that canonical IDs can use the thinking variant when reasoning is enabled.
- **Tooling**: `npm run lint` (Biome check), `npm run format` (Biome check --write), and `npm run typecheck` (TypeScript noEmit). Added `biome.json` and `tsconfig.json`.

## [0.1.1]

Small fixes.

## [0.1.0]

Initial release with Cursor Agent CLI provider, dynamic model discovery, and auth commands.
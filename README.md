# Token Usage (`orca-plugin-token-usage`)

Cross-platform Orca plugin for tracking AI coding agent token usage and estimated cost across **Antigravity**, **Codex**, **Kimi CLI / Code**, **Claude Code**, **Grok Build (Cursor)**, **OpenCode**, **GLM / ZCode**, **Hermes Agent**, **MiniMax Code**, **MiMo Code**, **Gemini CLI**, **DeepSeek Harness**, **Cline**, **Roo Code**, **Kilo Code**, **Pi / OMP**, **Windows WSL**, and **peer Orca machines**.

## Features

- **Hybrid Data Source Layer (Local Raw Logs + Orca Host API Enrichment)**
  - **Antigravity** (Orca internal `agy-sessions` + external IDE `~/.gemini/antigravity` + CLI `~/.gemini/antigravity-cli`): zero-dependency read-only `node:sqlite` reader with WAL-safe temporary copies, pure-TypeScript protobuf decoder for `gen_metadata` and `steps`, and `conversation_summaries.db` workspace/subagent attribution.
  - **Codex** (`$CODEX_HOME/sessions/**/rollout-*.jsonl` or `~/.codex/sessions`): streaming JSONL parser accumulating per-turn `last_token_usage` deltas with duplicate cumulative-total snapshot protection and disjoint token decomposition.
  - **Kimi CLI / Code** (`~/.kimi/sessions/<workspace_hash>/<session_id>/wire.jsonl` and `~/.kimi-code/sessions/<wd_dir>/session_<uuid>/agents/<agentId>/wire.jsonl`): v1 `StatusUpdate` parser deduplicated by `message_id` plus v2 `usage.record` parser with `state.json` workspace resolution and subagent attribution.
  - **Claude Code** (`$CLAUDE_CONFIG_DIR/projects/**/*.jsonl` or `~/.claude/projects`): assistant usage parser deduplicating streaming partial chunks by `message.id` and attributing sidechain subagents.
  - **Grok Build (Cursor)** (`$GROK_HOME/sessions/**/usage.json` or `~/.grok/sessions`): per-turn `modelUsage` parser with disjoint input/cache/output/reasoning accounting and workspace resolution via `summary.json`, `.cwd`, or encoded directory names.
  - **OpenCode** (`$OPENCODE_DATA_DIR/opencode.db` or `$XDG_DATA_HOME/opencode`): WAL-safe SQLite reader for `message` and `session` tables plus legacy `storage/message/**/*.json` fallback without double-counting migrated messages.
  - **GLM / ZCode** (`$ZCODE_HOME/cli/db/db.sqlite` or `~/.zcode/cli/db`): WAL-safe SQLite reader for `model_usage` and `session` tables with inclusive input/output decomposition.
  - **Hermes Agent** (`$HERMES_HOME/state.db`, `%LOCALAPPDATA%\hermes`, or `~/.hermes`): WAL-safe SQLite reader for `session_model_usage` with fallback to `sessions`.
  - **MiniMax Code** (`$MINIMAX_HOME/sqlite.db` or `~/.minimax`): WAL-safe SQLite reader for `token_usage` that suppresses duplicate embedded OpenCode rows whenever OpenCode scanning is active.
  - **MiMo Code** (`$MIMOCODE_DATA_DIR/mimocode.db` or `$XDG_DATA_HOME/mimocode`): WAL-safe SQLite reader for `message` and `session` tables.
  - **Gemini CLI** (`$GEMINI_CLI_HOME/tmp/**/chats/session-*.json` or `~/.gemini/tmp`): JSON session parser resolving `.project_root` workspaces and decomposing cached input, tool output, and thinking tokens.
  - **DeepSeek Harness (`dsh`)** (`$DSH_HOME` or `~/.dsh`): decompresses `sessions/**/*.jsonl.zstd` turn usage events via Node `zlib.zstdDecompressSync` with non-overlapping fallback to `storages/session_projcache/sessions/*.json` session totals.
  - **Cline / Roo Code / Kilo Code** (VS Code, Insiders, Cursor, Windsurf, Antigravity, VSCodium, and WSL VS Code Server `globalStorage`): parses `tasks/<taskId>/ui_messages.json` `api_req_started` events enriched by `state/taskHistory.json` with OpenAI-inclusive vs. Anthropic-disjoint accounting.
  - **Pi / Oh-My-Pi (`pi`)** (`$PI_CODING_AGENT_SESSION_DIR`, `~/.pi/agent/sessions`, and `~/.omp/agent/sessions`): streaming JSONL parser tracking `session` headers, `model_change` events, and all billed assistant `message` usage entries across tree branches.
  - **Orca Enrichment & Fallback**: enriches workspace paths and session IDs via `workspace.list`, `project.list`, and `agent.listSessions` (`history:read`), and includes summary-granularity fallback rows for other Orca-supported agents (e.g. Muse).
  - **Incremental Caching**: caches per-file compact numeric buckets in chunked `orca.storage` entries keyed by `(mtimeMs, size, walMtimeMs, walSize)`, without storing conversation text.
  - **Cross-Platform & WSL**: auto-discovers Windows, macOS, Linux, optional running Windows WSL distros (`\\wsl.localhost\<distro>` / `\\wsl$\<distro>`), and user-added custom paths.
- **Multi-Machine Direct Peer HTTP Sync**
  - Embedded read-only `node:http` server (`GET /v1/meta`, `GET /v1/usage?from=&to=`) serving strictly aggregated numeric summaries (zero conversation content or local paths).
  - Protected by a shared Bearer token stored in encrypted `orca.secrets` (never plaintext in settings; refuses non-loopback binding without a token).
  - Concurrent peer pull client with short timeouts, offline cache fallback (`Offline (last synced ...)`), Test Connection action, and paired Orca server discovery via `orca environment list --json`.
- **Theme-Adaptive Sidebar Panel & Status Bar**
  - Status bar item showing today's total tokens and estimated USD cost.
  - Zero-CDN HTML sidebar panel adapting to `--orca-*` theme variables and light/dark `theme` events.
  - Native SVG Daily Activity Heatmap and Token Distribution Bar, editable Model Pricing table, Machine / Time Range / Origin / Subagent filters, and CSV / JSON export via `orca.files.saveAs`.

## Development & Verification

```sh
orca plugin types .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

To load in Orca for local development:

```sh
orca plugin dev watch .
```

## Capabilities Requested

- `workspace:read`: map workspace paths to Orca project names and branches.
- `agent:read`: subscribe to `agent.status.changed` for debounced refreshes when agents finish.
- `history:read`: enrich Orca-origin sessions and include fallback summaries for other Orca agents.
- `storage:own`: store stable machine ID, incremental numeric scan cache, pricing overrides, and offline peer snapshots (zero conversation text).
- `settings:own`: persist source toggles, custom paths, and Peer HTTP configuration.
- `secrets:own`: store the Peer HTTP shared Bearer token in the OS keyring.

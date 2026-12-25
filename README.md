# Token Usage (`orca-plugin-token-usage`)

Cross-platform Orca plugin for tracking AI coding agent token usage and estimated cost across **Antigravity**, **Codex**, **Kimi CLI**, **Claude Code**, **Windows WSL**, and **peer Orca machines**.

## Features (V1)

- **Hybrid Data Source Layer (Local Raw Logs + Orca Host API Enrichment)**
  - **Antigravity** (Orca internal `agy-sessions` + external IDE `~/.gemini/antigravity` + CLI `~/.gemini/antigravity-cli`): zero-native-build read-only SQLite reader (`node:sqlite` primary with `sql.js` fallback), WAL-safe temporary copy so live sessions are never blocked, pure-TypeScript protobuf wire-format decoder for `gen_metadata` and `steps` with schema sanity checks, and `conversation_summaries.db` workspace/subagent attribution.
  - **Codex** (`$CODEX_HOME/sessions/**/rollout-*.jsonl` or `~/.codex/sessions`): streaming JSONL parser accumulating per-turn `last_token_usage` deltas with duplicate cumulative-total snapshot protection and disjoint token decomposition.
  - **Kimi CLI** (`~/.kimi/sessions/<workspace_hash>/<session_id>/wire.jsonl`): `StatusUpdate` parser deduplicated by `message_id`, resolving workspace paths via `kimi.json` and default model via `config.toml`.
  - **Claude Code** (`$CLAUDE_CONFIG_DIR/projects/**/*.jsonl` or `~/.claude/projects`): assistant usage parser deduplicating streaming partial chunks by `message.id` and attributing sidechain subagents.
  - **Orca Enrichment & Fallback**: enriches workspace paths and session IDs via `workspace.list`, `project.list`, and `agent.listSessions` (`history:read`), and includes summary-granularity fallback rows for other Orca-supported agents (e.g. OpenCode, Muse).
  - **Incremental Caching**: caches per-file compact numeric buckets in chunked `orca.storage` entries keyed by `(mtimeMs, size, walMtimeMs, walSize)` — never storing conversation text.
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

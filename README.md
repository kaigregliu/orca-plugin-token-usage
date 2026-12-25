# Token Usage

Cross-platform Orca plugin that tracks AI coding agent token usage across 16 local agent harnesses, Windows WSL, and peer Orca machines.

![Token Usage plugin overview](assets/cover.png)

## Install

Install from Orca in **Settings**, then **Plugins**, and search for **Token Usage** (`kaigregliu.token-usage`).

You can also install directly from Git using the Orca CLI:

```sh
orca plugin install https://github.com/kaigregliu/orca-plugin-token-usage.git
```

Requires Orca `>=1.4.300`.

## Features

- **16 local coding agent adapters**: Reads session logs directly from disk and enriches workspace and branch metadata through the Orca host API.
- **Dynamic 365-day heatmap and breakdown**: Displays up to 365 days of daily activity in a responsive SVG heatmap, splits tokens into input, cache read, cache write, output, and reasoning, and groups totals by provider, model, project, and workspace.
- **Filters and export**: Filters usage by machine, time range (`Today`, `7d`, `30d`, `90d`, `All`), origin (`All`, `Orca Only`, `External Only`), and subagent turns. Exports filtered reports as CSV or JSON with `orca.files.saveAs`.
- **Status bar summary**: Displays today's token total in the Orca status bar and opens the panel on click.
- **Optional cost estimates**: Hides USD cost estimates and the **Model Pricing** editor by default. Turn on **Show Estimated Cost & Model Pricing** in the panel or plugin settings to show estimated costs and edit per-model rates.
- **Theme-adaptive UI**: Follows Orca light and dark themes through `--orca-*` CSS variables with zero external CDN assets.
- **Multi-machine peer sync**: Aggregates usage across Windows, macOS, Linux, and WSL machines over a read-only HTTP server authenticated with a shared Bearer token.

## Supported sources

| Provider | Default local locations | How it parses |
| --- | --- | --- |
| Antigravity | Orca `agy-sessions`, `~/.gemini/antigravity`, `~/.gemini/antigravity-cli` | Copies WAL-active SQLite databases to a temporary file and reads them with `node:sqlite`, decoding `gen_metadata` and `steps` protobuf fields in TypeScript. |
| Codex | `$CODEX_HOME/sessions/**/rollout-*.jsonl` or `~/.codex/sessions` | Streams JSONL turns and accumulates per-turn `last_token_usage` deltas with duplicate snapshot protection. |
| Kimi CLI / Code | `~/.kimi/sessions/.../wire.jsonl` and `~/.kimi-code/sessions/.../wire.jsonl` | Parses v1 `StatusUpdate` events deduplicated by `message_id` and v2 `usage.record` events with `state.json` workspace and subagent attribution. |
| Claude Code | `$CLAUDE_CONFIG_DIR/projects/**/*.jsonl` or `~/.claude/projects` | Deduplicates streaming assistant chunks by `message.id` and attributes sidechain subagents. |
| Grok Build (Cursor) | `$GROK_HOME/sessions/**/usage.json` or `~/.grok/sessions` | Parses per-turn `modelUsage` with disjoint token accounting and resolves workspaces from `summary.json`, `.cwd`, or directory names. |
| OpenCode | `$OPENCODE_DATA_DIR/opencode.db` or `$XDG_DATA_HOME/opencode` | Reads `message` and `session` tables from WAL-safe SQLite copies plus legacy `storage/message/**/*.json` without double-counting migrated messages. |
| GLM / ZCode | `$ZCODE_HOME/cli/db/db.sqlite` or `~/.zcode/cli/db` | Reads `model_usage` and `session` tables from WAL-safe SQLite copies with inclusive input and output decomposition. |
| Hermes Agent | `$HERMES_HOME/state.db`, `%LOCALAPPDATA%\hermes`, or `~/.hermes` | Reads `session_model_usage` with fallback to `sessions` from WAL-safe SQLite copies. |
| MiniMax Code | `$MINIMAX_HOME/sqlite.db` or `~/.minimax` | Reads `token_usage` from WAL-safe SQLite copies and suppresses duplicate embedded OpenCode rows when OpenCode scanning is active. |
| MiMo Code | `$MIMOCODE_DATA_DIR/mimocode.db` or `$XDG_DATA_HOME/mimocode` | Reads `message` and `session` tables from WAL-safe SQLite copies. |
| Gemini CLI | `$GEMINI_CLI_HOME/tmp/**/chats/session-*.json` or `~/.gemini/tmp` | Parses JSON session files, resolves `.project_root` workspaces, and separates cached input, tool output, and thinking tokens. |
| DeepSeek Harness (`dsh`) | `$DSH_HOME` or `~/.dsh` | Decompresses `sessions/**/*.jsonl.zstd` turn usage events with Node `zlib.zstdDecompressSync` and falls back to `storages/session_projcache/sessions/*.json`. |
| Cline / Roo Code / Kilo Code | VS Code, Insiders, Cursor, Windsurf, Antigravity, VSCodium, and WSL VS Code Server `globalStorage` | Parses `tasks/<taskId>/ui_messages.json` `api_req_started` events enriched with `state/taskHistory.json`. |
| Pi / Oh-My-Pi (`pi`) | `$PI_CODING_AGENT_SESSION_DIR`, `~/.pi/agent/sessions`, `~/.omp/agent/sessions` | Streams JSONL session headers, `model_change` events, and billed assistant `message` usage across tree branches. |
| Windows WSL | `\\wsl.localhost\<distro>` and `\\wsl$\<distro>` | Optional toggle that discovers the same provider directories inside running WSL distributions. |
| Orca fallback | Orca host session history (`history:read`) | Adds summary-level records for other Orca agents not covered by a dedicated local parser. |

You can add extra directories under **Sources & Peers** in the panel or through the `customPathsJson` setting.

## Multi-machine peer sync

Each machine runs one shared configuration that acts as both a read-only server (for other machines to pull from) and a client (to pull from remote peers).

The embedded `node:http` server exposes two read-only endpoints:

- `GET /v1/meta`: Returns machine ID, alias, platform, and plugin version.
- `GET /v1/usage?from=&to=`: Returns aggregated numeric token buckets for the requested date range.

### How the shared Bearer token works

Every machine in the same sync group must save the **exact same** `Shared Bearer Token`. Each machine uses that single token both to verify incoming requests on its own server and to authenticate outgoing requests to every remote peer.

Generate the token on **one** machine only, copy it, and paste the same string onto every other machine. Clicking **Generate** separately on each machine creates different tokens and causes `Unauthorized (401)`.

### Step-by-step setup

1. **On Machine A (first machine)**:
   - Open **Sources & Peers** in the **Token Usage** panel.
   - Click **Generate** under **Shared Bearer Token**, then click **Copy Token** immediately and keep the token handy.
   - Pick a reachable **Bind Host** (for example your Tailscale IP `100.x.y.z`, LAN IP, or `0.0.0.0`), check **Enable Read-Only Peer HTTP Server**, and click **Save Server**. Confirm the top badge turns green (`Listening <ip>:17831`).
2. **On Machine B (and any additional machines)**:
   - Open **Sources & Peers**.
   - Paste the **exact same token** copied from Machine A into **Shared Bearer Token** (do not click **Generate** again).
   - Pick Machine B's Tailscale or LAN **Bind Host**, check **Enable Read-Only Peer HTTP Server**, and click **Save Server**.
3. **Link machines under Remote Peer Machines**:
   - On whichever machine you want to view aggregated totals, click **Discover Paired Orca** and add the discovered peer machines.
   - Click **Test** on each peer row to verify it shows `Online`.

### Common peer sync errors

- **`Unauthorized (401)`**: The network connection reached the peer server, but the two machines have different `Shared Bearer Token` values. Copy one token and paste it into all machines, then click **Save Token**.
- **`503` (Bearer token not configured)**: The remote peer server is running without a saved token. Save the shared token on the remote machine.
- **`Unreachable` / timeout**: Check that the remote machine's server badge says `Listening`, that **Bind Host** is a Tailscale or LAN address (not `127.0.0.1`), and that local firewall rules allow TCP port `17831`.

The server refuses non-loopback bind addresses unless a Bearer token is stored in Orca Secrets. When a remote peer is offline, the panel displays its last cached snapshot.

## Privacy and security

- **No conversation text is stored or transmitted**: Incremental caches in `orca.storage` and responses from the Peer HTTP server contain only aggregated numeric token counts, timestamps, model IDs, and project labels.
- **No external telemetry**: The plugin makes no outbound network requests unless you configure remote peer URLs.
- **Encrypted token storage**: The Peer HTTP Bearer token is stored in the OS keyring through `orca.secrets` and never written to plain-text settings.

## Capabilities

This plugin runs with the `trusted-worker` execution profile so it can read local agent log files and optionally serve the local Peer HTTP endpoints.

| Capability | Purpose |
| --- | --- |
| `workspace:read` | Maps local workspace paths to Orca project names and branches. |
| `agent:read` | Listens for `agent.status.changed` to schedule debounced refreshes after agent turns complete. |
| `history:read` | Enriches Orca-origin sessions and includes summary fallback rows for other Orca agents. |
| `storage:own` | Persists machine ID, incremental numeric scan caches, model pricing overrides, and offline peer snapshots. |
| `settings:own` | Stores provider toggles, custom paths, display options, and Peer HTTP server settings. |
| `secrets:own` | Stores the shared Peer HTTP Bearer token in encrypted OS keyring storage. |

## Development

Run the Orca plugin validation and test suite from the repository root:

```sh
orca plugin types .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

Load the plugin into a running Orca instance for local development:

```sh
orca plugin dev watch .
```

## License

MIT. See [LICENSE](LICENSE).

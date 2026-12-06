<p align="center">
  <img src="assets/icon.png" alt="Auto Compact logo" width="96" />
</p>

<h1 align="center">Auto Compact for Orca</h1>

Automatically compacts idle CLI agent terminal sessions in [Orca](https://orca.stably.ai) when **live last-turn context usage** crosses a configurable threshold (default **200,000 tokens**, or **150,000 tokens** once an idle session's prompt cache TTL has expired), protects model pricing cliffs, queues unfocused-workspace compactions until focused, and configures native mid-run compaction for both **Claude Code** (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`) and **Codex** (`-c model_auto_compact_token_limit=...`) on launch.

Unlike cumulative session token counters (which can climb into millions over long chats even when the active window is small), Auto Compact reads the latest assistant turn directly from each harness's local or Windows WSL transcript so compactions fire only when the actual context window reaches your effective limit.

## Screenshot

<p align="center">
  <img src="assets/screenshot-live.png" alt="Auto Compact sidebar panel in Orca" width="520" />
</p>

## Supported CLI Harnesses

Auto Compact works out of the box with all CLI coding harnesses supported by Orca (on macOS, Linux, Windows, and Windows WSL via `\\wsl.localhost\<distro>\...`):

| Harness | Transcript Source | Live Context Reading | Auto Command / Launch Hook |
| --- | --- | --- | --- |
| **Claude Code** (`claude`) | `~/.claude/projects/*/<id>.jsonl` | Exact last-turn `input + cache_creation + cache_read + output` + `model` (skips `<synthetic>`) | `/compact` + `CLAUDE_CODE_AUTO_COMPACT_WINDOW` |
| **Codex** (`codex`) | `~/.codex/sessions/**/rollout-*-<id>.jsonl` | Exact `last_token_usage.total_tokens` + `model_context_window` + `turn_context.model` | `/compact` + `-c model_auto_compact_token_limit=...` |
| **OpenCode** (`opencode`, `opencode2`) | `~/.local/share/opencode/opencode.db` (read-only SQLite + fallback) | Exact latest assistant `tokens` (including `reasoning`) + `model` (`session_message`, `message`, `session_v2`) | `/compact` |
| **OMP** (`omp`) | `~/.omp/agent/sessions/*/*_<id>.jsonl` | Exact `contextSnapshot.promptTokens` (+ `output` for non-Cursor; never falls back to cumulative Cursor `usage.totalTokens`) + `model` + `nonMessageTokens` baseline | `/compact` |
| **Pi** (`pi`) | `~/.pi/agent/sessions/*/*_<id>.jsonl` | Exact `contextSnapshot.promptTokens + usage.output` + `model` | `/compact` |
| **Grok** (`grok`) | `~/.grok/sessions/*/<id>/signals.json` | Exact `contextTokensUsed`, `contextWindowTokens`, `primaryModelId` | `/compact` |
| **Hermes** (`hermes`) | `%LOCALAPPDATA%\hermes\state.db` or `~/.hermes/state.db` (read-only SQLite) | Exact non-compacted `messages.token_count`, or `~chars/4` estimate + `model` | `/compress` |
| **Gemini CLI** (`gemini`) | `~/.gemini/tmp/*/chats/*<id>*.json` | Exact latest `tokens.total` / `usageMetadata.totalTokenCount` + `model` | `/compress` |
| **Qwen Code** (`qwen-code`) | `~/.qwen/projects/**/*.jsonl` | Latest assistant usage record + `model` | `/compress` |
| **Factory Droid** (`droid`) | `~/.factory/sessions/**/*.jsonl` | Latest assistant usage record + `model` | `/compact` |
| **Kimi** (`kimi`) | `~/.kimi/sessions/**/*.jsonl` | Latest assistant usage record + `model` | `/compact` |

## What's New in v0.2.1

- **TTL-aware stale-cache compaction (`ttlAwareCompaction`, `ttlThresholdTokens`, `ttlMinutesOverride`):** Once an idle session's prompt cache has already expired, compacting incurs zero warm-cache bust penalty. Auto Compact lowers the effective threshold (default `150k`) for stale idle sessions while still honoring model pricing cliffs, the prefix-safe `30k` headroom floor guard, and anti-loop rules.
- **Provider cache-TTL auto-detection:** Detects Claude Code `usage.cache_creation.ephemeral_1h_input_tokens` (`60m`) vs `ephemeral_5m_input_tokens` (`5m`), defaults standard prompt caches across harnesses to `5m`, and extracts `lastTurnAt` cleanly across Claude, Codex, OpenCode, OMP, Pi, Grok, Gemini, and generic JSONL transcripts.
- **Immediate focus-triggered & background stale-cache sweeps:** Switching to a workspace (`workspace.changed`) checks idle sessions in that workspace so stale sessions compact immediately on focus alongside flushed pending entries, backed by a lightweight `unref()`'d 60s sweep interval that compacts focused sessions or queues unfocused ones.
- **Panel controls & stale-cache telemetry:** Adds a `TTL-aware` toggle in the sidebar panel, `Stale cache` / `TTL` session badges, and `(stale cache)` annotations in compaction records and notifications when triggered via TTL lowering.

## What's New in v0.2.0

- **Multi-workspace visibility & background focus queue (`workspace.changed`):** Resolves live `terminalId` and `state` across every running session's workspace via `agents.list({ workspaceId })`. When an idle session in a background workspace crosses threshold, Auto Compact queues it instead of silently failing and flushes the compaction automatically as soon as you switch to that workspace.
- **Native Codex mid-run compaction (`agent.launch.before`):** Appends `-c model_auto_compact_token_limit=<effectiveThreshold>` on Codex launches (respecting shell quoting and `--` delimiters, never duplicating an existing setting), alongside `CLAUDE_CODE_AUTO_COMPACT_WINDOW` for Claude Code.
- **Model-aware pricing-cliff protection (`respectModelCliffs`):** Automatically caps the effective threshold safely below known long-context pricing cliffs (`250k` for `gpt-6*` 272k 2x cliff, `180k` for `grok-4.7*` 200k 2x cliff, `85k` for `claude-haiku-5-5` 100k 5x cliff).
- **Anti-loop & prefix-safe floor guards:** Prevents repeated cooldown loops if a compaction leaves context above threshold, and requires at least `30k` tokens of working headroom above a session's observed baseline / post-compaction floor so heavy MCP sessions never thrash.
- **Evidence-backed presets & live before/after telemetry:** Updated presets to `150k / 200k / 220k / 250k` (removing the thrashing `100k` preset; keeping `200k` default and `220k` quality-first floor), backfills `tokensAfter` once context drops, and displays live compacted count, pending queue, and total tokens trimmed.
- **Reliable SQLite & OMP `cursor/*` parsing:** Includes `reasoning` tokens and model metadata on OpenCode v2, adds a read-only SQLite fallback if `node:sqlite` is unavailable, and never falls back to multi-call cumulative `usage.totalTokens` on OMP `cursor/*` turns.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable automatic compaction of idle CLI terminal sessions. |
| `thresholdTokens` | `200000` | Context token threshold (`20,000` – `2,000,000`). |
| `deltaTokens` | `50000` | Additional context tokens required before re-compacting if context never dipped below threshold after the prior compaction. |
| `cooldownSeconds` | `120` | Minimum seconds between automatic compactions for the same session. |
| `compactCommand` | `auto` | Slash command to send (`auto` selects `/compress` for Hermes, Gemini, and Qwen Code, and `/compact` for all other CLI harnesses). |
| `agents` | `""` | Comma-separated allow-list of agent IDs (empty watches all CLI harnesses). |
| `injectClaudeEnv` | `true` | Set `CLAUDE_CODE_AUTO_COMPACT_WINDOW` on Claude Code launches. |
| `injectCodexFlag` | `true` | Append `-c model_auto_compact_token_limit=<threshold>` on Codex launches (skipped if already set). |
| `respectModelCliffs` | `true` | Cap effective threshold below known model pricing cliffs (`gpt-6*`, `grok-4.7*`, `claude-haiku-5-5`). |
| `ttlAwareCompaction` | `true` | Opportunistically compact idle sessions at a lower threshold once their prompt cache TTL has expired. |
| `ttlThresholdTokens` | `150000` | Lower context threshold (`50,000` – `1,000,000`) applied once an idle session's prompt cache has expired. |
| `ttlMinutesOverride` | `0` | Cache TTL override in minutes (`0` = auto-detect: `60m` for Claude 1h cache, `5m` default; `0` – `180`). |
| `notifyOnCompact` | `true` | Show a desktop notification when an automatic compaction triggers. |

## Permissions & Privacy

- **100% local, zero network access.** Auto Compact never opens network sockets or sends any data off your machine.
- Transcript files and SQLite databases are opened **read-only** (JSONL files only tail-read the last 512 KB).
- Requested Orca capabilities: `agent:read`, `history:read`, `workspace:read`, `terminal:send`, `storage:own`, `settings:own`, `notifications:show`.

## Known Orca Limitations

- **Active workspace send policy:** Orca's `terminal:send` security policy only allows plugins to write to terminals inside the currently focused workspace. Auto Compact now queues over-threshold idle sessions in background workspaces and flushes them automatically when their workspace becomes focused.
- **Native Orca Chat tabs (including Antigravity):** Plugins cannot inspect or send commands to native chat tabs. Use each agent's built-in compaction settings or run `/compact` in the chat UI.

## Development

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load . --approve <fingerprint> --json
```

## License

MIT — see [LICENSE](LICENSE).

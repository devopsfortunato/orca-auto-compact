# Auto Compact for Orca

![Auto Compact cover banner](assets/cover.png)

Automatically compacts idle CLI agent terminal sessions in [Orca](https://orca.stably.ai) when **live last-turn context usage** crosses a configurable threshold (default **200,000 tokens**), and sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` on Claude Code launches.

Unlike cumulative session token counters (which can climb into millions over long chats even when the active window is small), Auto Compact reads the latest assistant turn directly from each harness's local or Windows WSL transcript so compactions fire only when the actual context window reaches your limit.

## Screenshots

### Live in Orca — real sidebar panel tracking active CLI sessions
<p align="center">
  <img src="assets/screenshot-live.png" alt="Auto Compact live sidebar panel in Orca" width="520" />
</p>

### Dark theme — live context tracking & automatic `/compact`
![Auto Compact dark theme workspace](assets/screenshot-dark.png)

### Light theme — multi-harness `/compress` routing & manual controls
![Auto Compact light theme workspace](assets/screenshot-light.png)

### Sidebar states, quick presets & configuration
![Auto Compact sidebar states and settings](assets/screenshot-panel-states.png)

## Supported CLI Harnesses

Auto Compact works out of the box with all CLI coding harnesses supported by Orca (on macOS, Linux, Windows, and Windows WSL via `\\wsl.localhost\<distro>\...`):

| Harness | Transcript Source | Live Context Reading | Auto Command |
| --- | --- | --- | --- |
| **Claude Code** (`claude`) | `~/.claude/projects/*/<id>.jsonl` | Exact last-turn `input + cache_creation + cache_read + output` (skips `<synthetic>`) | `/compact` + `CLAUDE_CODE_AUTO_COMPACT_WINDOW` |
| **Codex** (`codex`) | `~/.codex/sessions/**/rollout-*-<id>.jsonl` | Exact `last_token_usage.total_tokens` + `model_context_window` | `/compact` |
| **OpenCode** (`opencode`, `opencode2`) | `~/.local/share/opencode/opencode.db` (read-only SQLite) | Exact latest assistant `tokens` (v1 `message` & v2 `session_message`) | `/compact` |
| **OMP** (`omp`) | `~/.omp/agent/sessions/*/*_<id>.jsonl` | Exact `contextSnapshot.promptTokens + usage.output` | `/compact` |
| **Pi** (`pi`) | `~/.pi/agent/sessions/*/*_<id>.jsonl` | Exact `contextSnapshot.promptTokens + usage.output` | `/compact` |
| **Grok** (`grok`) | `~/.grok/sessions/*/<id>/signals.json` | Exact `contextTokensUsed` & `contextWindowTokens` | `/compact` |
| **Hermes** (`hermes`) | `%LOCALAPPDATA%\hermes\state.db` or `~/.hermes/state.db` (read-only SQLite) | Exact non-compacted `messages.token_count`, or `~chars/4` estimate when unpopulated | `/compress` |
| **Gemini CLI** (`gemini`) | `~/.gemini/tmp/*/chats/*<id>*.json` | Exact latest `tokens.total` / `usageMetadata.totalTokenCount` | `/compress` |
| **Qwen Code** (`qwen-code`) | `~/.qwen/projects/**/*.jsonl` | Latest assistant usage record | `/compress` |
| **Factory Droid** (`droid`) | `~/.factory/sessions/**/*.jsonl` | Latest assistant usage record | `/compact` |
| **Kimi** (`kimi`) | `~/.kimi/sessions/**/*.jsonl` | Latest assistant usage record | `/compact` |

## Features

- **Automatic idle compaction (`agent.status.changed`)** — Watches CLI agent terminals as they finish a turn (`waiting` or `done`). Once live context crosses `thresholdTokens`, sends the harness's compact slash command (`enter: true`).
- **Anti-loop guard** — Enforces both a per-session cooldown (`cooldownSeconds`, default `120s`) and a re-compact delta (`deltaTokens`, default `50,000` tokens) so a session that remains above threshold isn't spammed repeatedly.
- **Claude Code launch hook (`agent.launch.before`)** — Injects `CLAUDE_CODE_AUTO_COMPACT_WINDOW` set to your configured threshold when launching `claude` in an Orca terminal (without overwriting an explicit value).
- **Sidebar panel & status bar** — Toggle auto-compaction on/off, jump between `100k` / `200k` / `300k` presets, run an on-demand check, trigger one-click compaction on any idle terminal in the active workspace, and inspect recent compactions.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable automatic compaction of idle CLI terminal sessions. |
| `thresholdTokens` | `200000` | Context token threshold (`20,000` – `2,000,000`). |
| `deltaTokens` | `50000` | Additional context tokens required before re-compacting the same session if tokens did not drop below the prior compaction count. |
| `cooldownSeconds` | `120` | Minimum seconds between automatic compactions for the same session. |
| `compactCommand` | `auto` | Slash command to send. `auto` selects `/compress` for Hermes, Gemini, and Qwen Code, and `/compact` for all other CLI harnesses. Set a custom command (e.g. `/compact keep summary`) to override globally. |
| `agents` | `""` | Comma-separated allow-list of agent IDs (empty watches all CLI harnesses). |
| `injectClaudeEnv` | `true` | Set `CLAUDE_CODE_AUTO_COMPACT_WINDOW` on Claude Code launches. |
| `notifyOnCompact` | `true` | Show a desktop notification when an automatic compaction triggers. |

## Permissions & Privacy

- **100% local, zero network access.** Auto Compact never opens network sockets or sends any data off your machine.
- Transcript files and SQLite databases are opened **read-only** (JSONL files only tail-read the last 512 KB).
- Requested Orca capabilities: `agent:read`, `history:read`, `terminal:send`, `storage:own`, `settings:own`, `notifications:show`.

## Known Orca Limitations

- **Active workspace scope:** Orca's `terminal:send` security policy only allows plugins to write to terminals inside the currently focused workspace (unless opened by the plugin). Idle sessions in background workspaces are safely skipped until focused.
- **Native Orca Chat tabs (including Antigravity):** Plugins cannot inspect or send commands to native chat tabs. Use each agent's built-in compaction settings or run `/compact` in the chat UI.

## Development

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load . --approve --json
```

## License

MIT — see [LICENSE](LICENSE).

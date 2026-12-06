# Changelog

All notable changes to **Auto Compact for Orca** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-12-06

### Added
- **TTL-aware compaction:** Detects prompt-cache expiry (automatically distinguishing Claude 1-hour `ephemeral_1h_input_tokens` caches from standard 5-minute prompt caches) and opportunistically compacts idle sessions at a lower threshold once the cache is already cold — avoiding warm-cache bust penalties while trimming long-running sessions sooner.
- **TTL settings & panel controls:** Added `ttlAwareCompaction` (default `true`), `ttlThresholdTokens` (default `150,000`), and `ttlMinutesOverride` (`0` = auto-detect), plus a live `TTL-aware` panel switch, `Stale cache` session badges, and `(stale cache)` compaction telemetry.
- **Focus & background stale-cache sweeps:** Focusing a workspace via `workspace.changed` now immediately evaluates idle sessions whose prompt cache expired while unfocused, alongside a lightweight unref'd background sweep that respects model pricing cliffs, prefix-safe floor headroom, and anti-loop guards.
- **CI/CD, secret scanning & release automation:**
  - GitHub Actions CI (`.github/workflows/ci.yml`) running pinned Gitleaks history/tree secret scans, zero-dependency manifest & hygiene validation, portable Node 24 TypeScript unit/integration tests, release archive build verification, and pre-commit hygiene checks.
  - Automated GitHub Release workflow (`.github/workflows/release.yml`) gated on Gitleaks, version/changelog parity (`--tag vX.Y.Z`), and unit tests, publishing clean `.tar.gz` and `.zip` archives alongside `SHA256SUMS.txt` and extracted release notes.
  - Local developer guardrails: `.gitleaks.toml`, `.pre-commit-config.yaml`, cross-platform `.githooks/pre-commit`, `scripts/install-hooks.mjs`, and `.github/dependabot.yml`.

## [0.2.0] - 2026-12-05

### Added
- **Multi-workspace agent discovery:** Resolves live `terminalId`, `state`, and `model` across every active workspace using `agents.list({ workspaceId })` instead of only the currently focused workspace.
- **Unfocused-workspace focus-retry queue:** When an over-threshold idle session lives in a background workspace (where Orca's `terminal:send` policy blocks sends), Auto Compact queues it and flushes the compaction automatically when `workspace.changed` focuses that workspace.
- **Native Codex mid-run launch flag (`injectCodexFlag`):** Appends `-c model_auto_compact_token_limit=<effectiveThreshold>` on Codex launches via `agent.launch.before`, matching `codex` strictly as the executable token across chained commands, `--` delimiters, and `powershell`/`cmd`/`bash` wrappers without duplicating an existing limit.
- **Model pricing-cliff protection (`respectModelCliffs`):** Caps effective thresholds safely below known long-context pricing cliffs (`250k` for `gpt-6*`, `180k` for `grok-4.7*`, `85k` for `claude-haiku-5-5`).
- **Prefix-safe floor guard & anti-loop protection:** Enforces at least `30k` working headroom above observed session baseline/post-compaction floors (without ever exceeding hard pricing-cliff caps) and blocks flat-context infinite loops when `deltaTokens === 0`.
- **Evidence-backed presets & live `tokensAfter` telemetry:** Updated presets to `150k / 200k / 220k / 250k` (default `200k`), backfills post-compaction `tokensAfter` drops into history, and tracks cumulative `totalTokensTrimmed` and `pendingCount`.

### Fixed
- **OMP `cursor/*` cumulative-usage guard:** Uses only `contextSnapshot.promptTokens` on Cursor-backed OMP turns and never falls back to multi-call cumulative `usage.totalTokens`.
- **OpenCode v2 & SQLite reliability:** Includes `reasoning` tokens, queries `session_message`/`message`/`session_v2`, and falls back to read-only Python `sqlite3` (with URI encoding for `#`/`?` paths) when `node:sqlite` cannot open WAL databases.
- **Serialized state updates:** Serializes persisted-state mutations and acquires synchronous in-flight locks in `triggerCompact()` to eliminate duplicate sends on overlapping events.

## [0.1.0] - 2026-11-28

### Added
- Initial release of **Auto Compact** for Orca (`manifestVersion: 2`, `pluginApi: 1`).
- Exact last-turn context token readers across Claude Code, Codex, OpenCode, OMP, Pi, Grok, Hermes, Gemini CLI, Qwen Code, Factory Droid, and Kimi (including Windows WSL transcripts).
- Automatic idle-session `/compact` and `/compress` triggers with configurable threshold, re-compact delta, cooldown, and agent allow-list.
- Native Claude Code `CLAUDE_CODE_AUTO_COMPACT_WINDOW` injection via `agent.launch.before`.
- Live Orca sidebar panel (`src/panel.tsx`) and status bar indicator with quick toggle and threshold presets.

[0.2.1]: https://github.com/devopsfortunato/orca-auto-compact/compare/v0.1.0...v0.2.1
[0.1.0]: https://github.com/devopsfortunato/orca-auto-compact/releases/tag/v0.1.0

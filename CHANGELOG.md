# Changelog

All notable changes to **Auto Compact for Orca** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-06

### Added
- **Structured anchor focus prompts (`structuredFocusPrompt`, default `true`):** Deterministic, zero-LLM transcript and live tool-event anchor extractor (`src/transcript_anchors.ts`) that appends single-line PTY-safe preservation instructions (verbatim user constraints, edited files, verified test/error state + failed approaches, lossless local transcript path pointer, and end-positioned active goal) strictly on verified focus-capable harnesses (`claude`, `omp`, `pi`, `hermes`). Non-focus harnesses (`opencode`, `opencode2`, `codex`, `grok`, `gemini`, `qwen-code`, `droid`, `kimi`) always receive bare `/compact` or `/compress`.
- **Provenance isolation, anti-drift pinning & Hermes flag sanitization:** Reads standing user rules strictly from authenticated `role === 'user'` messages (scrubbing spoofed role headers to block compaction laundering), persists pre-Compaction-#1 canonical goals and constraints in `SessionLedger` across multi-round compactions, prefixes focus prompts with `Preserve:` to protect parser keywords, and strips Hermes `--preview`, `--dry-run`, and `--aggressive` flags anywhere in the argument string.
- **Phase-aware 3-zone compaction timing (`phaseAwareTriggers`, default `true`):** Subscribes to observe-only `agent.tool.after` (`src/phase_detector.ts`) to classify live trajectories (`PHASE_COMPLETE`, `ACTIVE_DEBUG`, `STUCK_ERROR_LOOP`, `END_OF_SESSION_LIKELY`, `NEUTRAL`). Compacts early in the `85%–100%` Soft Band on clean task boundaries or stuck error loops (with failed-approach summaries), allows a 1-turn grace deferral during active debugging (max `+20k` slack, never crossing model pricing cliffs), and defers likely end-of-session turns to cache TTL expiry.
- **Adaptive prefix-relative thresholds (`adaptivePrefixThreshold`, default `true`, `workingHeadroomTokens`, default `135,000`) & static prefix bloat diagnostics:** Sizes each session's warm compaction cap to `clamp(observedPrefix + workingHeadroom, 150k, 240k)` capped by hard model pricing cliffs (scaling headroom automatically for `<= 128k` context windows and falling back to `thresholdTokens` when unobserved), and surfaces an amber sidebar warning when static system + MCP tool schemas reach `>= 45k` tokens or `>= 30%` of effective cap.
- **OMP background handoff (`ompUseBackgroundHandoff`, default `false`) & copyable `CLAUDE.md` snippet:** Opt-in `/compact handoff <focus>` support for non-blocking OMP compaction plus a read-only copyable `## Compact Instructions` snippet in the sidebar's collapsible **Advanced & CLAUDE.md** section for native mid-run Claude Code compactions (never mutating repository files).
- **Opt-in local Claude Code large-file `Read` guardrail (`claudeIngressGuardrails`, default `false`):** Conservative `agent.tool.before` hook that injects `limit: 400` strictly on unbounded local Claude Code `Read` calls targeting files larger than `250 KB`, leaving normal source files, explicit `limit` calls, and non-Claude/WSL/SSH sessions untouched.
- **Local v0.3 verification telemetry:** Tracks 3-turn post-compaction read-call amnesia ratios (`preCompactReadShare`, `postCompactReadShare`, `amnesiaAvgRatio`), short-tail `<10`-turn exited compactions (`wastedCompactionCount`), `focusPromptUsed`, `triggerReason`, and `phase` locally in Orca's plugin store with zero network calls and zero new capabilities.

### Changed
- **Refreshed v0.3 sidebar panel (`src/panel.tsx`) & status bar:** Added `[Auto] [150k] [200k] [220k] [250k]` threshold preset bar, `Smart focus` and `Phase triggers` toggles, live phase badges (`Clean boundary`, `Debugging`, `Error loop`, `Wrap-up`), adaptive/focus session indicators, amber static-prefix bloat alerts, summary amnesia & wasted-compaction telemetry pills, compact command/reason history tags, and a collapsed-by-default **Advanced & CLAUDE.md** section. Default status bar label updated to `Auto-Compact Auto` when adaptive sizing is active.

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

[0.3.0]: https://github.com/devopsfortunato/orca-auto-compact/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/devopsfortunato/orca-auto-compact/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/devopsfortunato/orca-auto-compact/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/devopsfortunato/orca-auto-compact/releases/tag/v0.1.0

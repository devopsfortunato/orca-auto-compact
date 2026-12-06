<p align="center">
  <img src="assets/icon.png" alt="Auto Compact logo" width="96" />
</p>

<h1 align="center">Auto Compact for Orca</h1>

Intelligently compacts idle CLI agent terminal sessions in [Orca](https://orca.stably.ai) using **exact live last-turn context usage**, **adaptive prefix-relative limits** (default **Auto**: observed static prefix + **135,000** working headroom clamped to `150k–240k`, falling back to **200,000** tokens or **150,000** once prompt-cache TTL expires), **structured preservation focus prompts** on verified focus-capable harnesses, **phase-aware timing**, model pricing-cliff protection, optional local Claude Code `>250 KB` `Read` guardrails, and native mid-run launch configuration for **Claude Code** (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`) and **Codex** (`-c model_auto_compact_token_limit=...`).

Unlike cumulative session token counters (which can climb into millions over long chats even when the active window is small), Auto Compact reads the latest assistant turn directly from each harness's local or Windows WSL transcript so compactions fire only when the actual context window reaches your effective limit.

## Screenshot

<p align="center">
  <img src="assets/screenshot-live.png" alt="Auto Compact sidebar panel in Orca" width="520" />
</p>

## What's New in v0.3.0

`v0.3.0` adds five prefix-cache-safe, zero-API-key upgrades grounded in empirical CLI telemetry and verified 2025–2026 compaction research (while deliberately rejecting cache-hostile per-step observation masking — `+38%` to `+116%` cached cost in `arXiv:2611.22238`, `0/42` wins in `arXiv:2610.35496`, `+608.5%` uncached prefill in `arXiv:2610.34763` — and token-level perplexity pruning, which collapses coding-agent action grammars to reward `<= 0.05` in 17/17 cells in `arXiv:2605.26596` and raises cost `+40.1%` in `arXiv:2607.15516`):

1. **Mechanically extracted, constraint-pinned structured focus prompts (`structuredFocusPrompt`, default `true`):**
   - Deterministically extracts four provenance-isolated anchor slots from local transcripts plus live `agent.tool.after` signals in `<5 ms` with zero LLM calls: verbatim user constraints (strictly from authenticated `role === 'user'` messages, never tool outputs or assistant prose), recently edited files, verified test/error state + failed dead-end approaches, a lossless local transcript path pointer, and the active goal placed last.
   - Persists pre-Compaction-#1 `canonicalGoal` and `canonicalConstraints` across multi-round compactions ("never compact a compaction") and scrubs spoofed bracket/XML role headers (`[User]:`, `[System]:`, `<system>`) to defend against prompt/compaction laundering inside the extracted focus text.
   - **Research backing & caveats:** `Compact-Bench` (`arXiv:2610.31710`: LLM summaries retain `<= 16.0%` of recurring details vs. `79.1%` mechanical extraction), `The Compaction Cliff` (`arXiv:2608.22752`), `Governance Decay` (`arXiv:2606.22528`), `Side Constraints` (`arXiv:2608.11242`), `Compaction-Friendly Benchmarks` (`arXiv:2610.31778`), `Source-Judged Compaction` (`arXiv:2610.20927`: `83%` of failed structured-compaction runs execute an ungrounded next step), `AC3` (`arXiv:2611.00518`: user-turn-only spec extraction), `CRE` (`arXiv:2605.23170`: end-positioned objective restores accuracy within `±4 pp`), `GrepMem` (`arXiv:2611.25123`: lossless log path pointer), `CliffCompaction` (`arXiv:2609.26779`), and `Compaction Laundering` (`arXiv:2610.29869`). **Caveats:** `ARCBench` (`arXiv:2611.03223`) shows that even when a rule survives in summary prose, compacted runs can still violate it `>2×` as often as full history — so Auto Compact frames rules as explicit verbatim directives and provides a standing `CLAUDE.md` snippet. Full serializer-level laundering defense remains harness-side.

2. **Phase-aware 3-zone compaction timing (`phaseAwareTriggers`, default `true`):**
   - Uses observe-only `agent.tool.after` trajectories to classify each session into `PHASE_COMPLETE`, `ACTIVE_DEBUG`, `STUCK_ERROR_LOOP`, `END_OF_SESSION_LIKELY`, or `NEUTRAL`, driving a **Soft Band (`85%–100%`) -> Hard Ceiling (`100%`)** state machine:
     - Fires early in the Soft Band on clean task boundaries (`git commit`, `gh pr create`, passing test suites, post-commit topic shifts) or stuck error loops (`>= 3` consecutive failing tool calls, injecting a failed-approach summary).
     - Grants a 1-turn grace deferral during `ACTIVE_DEBUG` (up to `+20k` slack, **never** crossing hard model pricing cliffs).
     - Defers `END_OF_SESSION_LIKELY` sessions to cache TTL expiry so finished sessions skip wasted wipes and only compact at zero warm-cache bust penalty if resumed later.
   - **Research backing & caveats:** `SelfCompact` (`arXiv:2606.23525`), `AutoCompact` (`arXiv:2610.02163`: `+9.2 pp` SWE-bench even inside 256k), `Switch-SWE` (`arXiv:2611.02017`: `-11.5 pp` on task switches), `PruneTIR` (`arXiv:2605.09931`), `PoS` (`arXiv:2610.01415`), `RE-TRAC` (`arXiv:2602.02486`), `CMV` (`arXiv:2602.22402`: `~10`-turn break-even amortization for prefix breaks), and `Keepalive Economics` (`arXiv:2607.19214`). **Caveat:** `agent.tool.after` is observe-only (`result: never`) and covers local Orca-hooked tool streams; SSH/WSL or sessions without recent tool events default cleanly to `NEUTRAL` and standard threshold/TTL rules.

3. **Adaptive prefix-relative thresholds (`adaptivePrefixThreshold`, default `true`) & static prefix bloat diagnostics:**
   - Sizes each session's warm cap to `clamp(observedPrefix + workingHeadroomTokens, 150k, 240k)` (default `workingHeadroomTokens = 135,000`), capped by model pricing cliffs, automatically scaling headroom down on smaller context windows (`<= 128k`), and falling back to `thresholdTokens` (`200k`) whenever static prefix tokens are unobserved.
   - Displays a subtle amber sidebar warning whenever `observedPrefixTokens >= 45k` or `>= 30%` of effective cap so you can disable unused MCP servers and cut Turn-1 linear token cost.
   - **Research backing & caveats:** `Folio` (`arXiv:2611.16627`: pricing the post-compaction landing budget), `AdaCoM` (`arXiv:2605.30785`: model-tier fidelity-reliability scaling), `Beyond Token Savings` (`arXiv:2609.32961`), `TSCG` (`arXiv:2605.26165`), `Gateway Cost Attribution` (`arXiv:2609.22114`: `21k–57k` tokens/turn static schema tax), `LongFuncEval` (`arXiv:2505.10570`: `-7%` to `-85%` tool-calling drop), and `arXiv:2607.17937` (**caveat:** Codex `gpt-5.4-mini` dropped `8/10 -> 3/10` at 299,140 chars at trend-level `p = 0.0698` while a second task remained at `100%`, demonstrating task-dependent rather than single universal thresholds).

4. **Non-blocking OMP background handoff (`ompUseBackgroundHandoff`, default `false`) & read-only `CLAUDE.md` helper:**
   - Opt-in `/compact handoff <focus>` runs OMP's native background handoff mode in place to avoid blocking interactive stalls when `structuredFocusPrompt` is enabled.
   - Adds a collapsible **Advanced & CLAUDE.md** sidebar section containing a read-only copyable `## Compact Instructions` snippet for Claude Code's native mid-run compactions (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`), without ever modifying files in your repository.
   - **Research backing & caveats:** `Bud ContextCompact 2.0` (`arXiv:2610.25516`: `+12.3 pp` SWE-bench on a local 27B SLM / 49K window — **caveat:** synchronous 161s blocking pauses erode wall-clock gains) and `SpecCompact` (`arXiv:2611.06876`: latency hiding). **Caveat:** `ompUseBackgroundHandoff` is opt-in (`false` by default) and applies only to OMP with `compactCommand = "auto"`.

5. **Opt-in local Claude Code large-file `Read` guardrail (`claudeIngressGuardrails`, default `false`):**
   - Conservative Tier-2 `agent.tool.before` hook that adds `limit: 400` strictly to unbounded local Claude Code `Read` calls targeting files `> 250 KB` (`~65k+` tokens, such as minified bundles, lockfiles, or giant logs), while leaving normal source files (`<= 250 KB`) and calls with an explicit `limit` untouched.
   - **Research backing & caveats:** `TokenPilot` (`arXiv:2606.17016`), `TurnCost` (`arXiv:2610.15093`), and `Gateway Cost Attribution` (`arXiv:2609.22114`: pre-append ingestion gating stays 100% prefix-cache safe). **Caveats:** Strictly scoped to `> 250 KB` p99 reads because `arXiv:2607.12161` proved aggressive tool-output truncation raised Claude Code billed cost `+6.8%` via recovery follow-up reads; additionally, Orca's `agent.tool.before` is synchronous **only on local Claude Code** (automatic no-op on other harnesses, WSL, and SSH).

## Supported CLI Harnesses & Verified Focus-Support Matrix

Auto Compact works across all CLI coding harnesses supported by Orca (macOS, Linux, Windows, and Windows WSL via `\\wsl.localhost\<distro>\...`). Inline focus-instruction dispatch was binary/source verified per harness so trailing text never breaks strict slash parsers:

| Harness | Transcript Source | Live Context Reading | Command / Launch Hook | Inline Focus Support (`v0.3.0`) |
| --- | --- | --- | --- | --- |
| **Claude Code** (`claude`) | `~/.claude/projects/*/<id>.jsonl` | Exact last-turn `input + cache_creation + cache_read + output` + `model` + `1h`/`5m` cache TTL (skips `<synthetic>`) | `/compact` + `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | **Focus-capable (Verified)** — sends `/compact Preserve: ...`; optional local `Read >250 KB` guardrail & `CLAUDE.md` snippet |
| **OMP** (`omp`) | `~/.omp/agent/sessions/*/*_<id>.jsonl` | Exact `contextSnapshot.promptTokens` (+ `output` for non-Cursor; never cumulative Cursor `usage.totalTokens`) + `model` + `nonMessageTokens` prefix | `/compact` (or `/compact handoff`) | **Focus-capable (Verified)** — sends `/compact Preserve: ...` (or `/compact handoff Preserve: ...` when opt-in enabled; avoids leading mode keywords) |
| **Pi** (`pi`) | `~/.pi/agent/sessions/*/*_<id>.jsonl` | Exact `contextSnapshot.promptTokens + usage.output` + `model` | `/compact` | **Focus-capable (Verified)** — sends `/compact Preserve: ...` |
| **Hermes** (`hermes`) | `%LOCALAPPDATA%\hermes\state.db` or `~/.hermes/state.db` (read-only SQLite) | Exact non-compacted `messages.token_count`, or `~chars/4` estimate + `model` + system-prompt prefix baseline | `/compress` | **Focus-capable (Verified)** — sends `/compress Preserve: ...` (prefixes `Preserve:` and strips `--preview`, `--dry-run`, `--aggressive` anywhere in text) |
| **OpenCode** (`opencode`, `opencode2`) | `~/.local/share/opencode/opencode.db` (read-only SQLite + fallback) | Exact latest assistant `tokens` (including `reasoning`) + `model` (`session_message`, `message`, `session_v2`) | `/compact` | **Bare `/compact` ONLY (Verified)** — OpenCode requires strict exact match `=== "/compact"`; focus text is never appended |
| **Codex** (`codex`) | `~/.codex/sessions/**/rollout-*-<id>.jsonl` | Exact `last_token_usage.total_tokens` + `model_context_window` + `turn_context.model` | `/compact` + `-c model_auto_compact_token_limit=...` | **Bare `/compact` ONLY (Verified)** — Codex TUI `/compact` takes no inline args *(note: upstream #34428 reports remote/cloud compaction may also bypass static launch-time `compact_prompt`)* |
| **Grok** (`grok`) | `~/.grok/sessions/*/<id>/signals.json` | Exact `contextTokensUsed`, `contextWindowTokens`, `primaryModelId` | `/compact` | **Bare `/compact` ONLY (Verified)** — no inline focus argument grammar |
| **Gemini CLI** (`gemini`) | `~/.gemini/tmp/*/chats/*<id>*.json` | Exact latest `tokens.total` / `usageMetadata.totalTokenCount` + `model` | `/compress` | **Bare `/compress` ONLY (Verified)** — takes no inline arguments |
| **Qwen Code** (`qwen-code`) | `~/.qwen/projects/**/*.jsonl` | Latest assistant usage record + `model` | `/compress` | **Bare `/compress` ONLY (Verified)** — takes no inline arguments |
| **Factory Droid** (`droid`) | `~/.factory/sessions/**/*.jsonl` | Latest assistant usage record + `model` | `/compact` | **Bare `/compact` ONLY** — gated off until inline focus grammar is verified |
| **Kimi** (`kimi`) | `~/.kimi/sessions/**/*.jsonl` | Latest assistant usage record + `model` | `/compact` | **Bare `/compact` ONLY** — gated off until inline focus grammar is verified |

## Local Telemetry (`v0.3.0`)

All telemetry stays **100% local** inside Orca's private `storage:own` plugin store (zero external network calls) so you can verify compaction quality directly on your own workload:

- **Post-compact read-call amnesia ratio (`amnesiaAvgRatio`):** Compares `Read`/`Grep`/`Glob`/search tool share across the 3 turns immediately *after* compaction (`postCompactReadShare`) against the pre-compaction baseline (`preCompactReadShare`), surfaced in the sidebar as `Post-compact read ratio <X.X>x` once completed 3-turn windows exist.
- **Short-tail / wasted compaction count (`wastedCompactionCount`):** Counts recorded compactions on exited sessions that ran fewer than 10 subsequent turns (`turnsAfterCompact < 10`), tracking whether phase-boundary and end-of-session TTL deferral eliminate low-ROI wipes.
- **Per-compaction & live session diagnostics:** Each `CompactionRecord` logs `tokens`, `tokensAfter` (backfilled once context drops, feeding `totalTokensTrimmed`), `focusPromptUsed`, `triggerReason` (`phase-complete-soft-band`, `error-loop-recovery`, `stale-cache`, `hard-cliff-ceiling`, `hard-ceiling`, `classic-threshold`, `manual`), `phase`, and `staleCache`. Live session rows also expose `observedPrefixTokens`, `prefixBloated`, `adaptiveApplied`, `softThreshold`, `phase`, and `focusCapable`.

## Previous Releases

### v0.2.1
- **TTL-aware stale-cache compaction (`ttlAwareCompaction`, `ttlThresholdTokens`, `ttlMinutesOverride`):** Lowers the effective threshold (default `150k`) once an idle session's prompt cache TTL has expired (auto-detecting Claude `ephemeral_1h` `60m` vs. `5m` standard caches), evaluated on workspace focus and a lightweight unref'd 60s background sweep.

### v0.2.0
- **Multi-workspace focus queue (`workspace.changed`), native Codex `-c` launch flag (`injectCodexFlag`), model pricing-cliff protection (`respectModelCliffs`), prefix-safe `30k` floor & anti-loop guards, evidence-backed `150k / 200k / 220k / 250k` presets, and reliable OpenCode v2 / OMP `cursor/*` readers.**

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable automatic compaction of idle CLI terminal sessions. |
| `thresholdTokens` | `200000` | Context token threshold (`20,000` – `2,000,000`); used directly in fixed mode or as fallback when adaptive prefix is unobserved. |
| `deltaTokens` | `50000` | Minimum additional context tokens (`0` – `1,000,000`) required before re-compacting if context never dipped below threshold after the prior compaction. |
| `cooldownSeconds` | `120` | Minimum seconds (`10` – `3,600`) between automatic compactions for the same session. |
| `compactCommand` | `"auto"` | Slash command to send (`"auto"` selects `/compress` for Hermes, Gemini, and Qwen Code, and `/compact` for all other CLI harnesses; custom overrides are sent verbatim). |
| `agents` | `""` | Comma-separated allow-list of agent IDs (empty watches all CLI harnesses; Orca Chat tabs are excluded). |
| `injectClaudeEnv` | `true` | Set `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to the effective threshold on Claude Code launches. |
| `injectCodexFlag` | `true` | Append `-c model_auto_compact_token_limit=<threshold>` on Codex launches (skipped if already configured). |
| `respectModelCliffs` | `true` | Cap effective thresholds safely below known long-context pricing cliffs (`250k` for `gpt-6*`, `180k` for `grok-4.7*`, `85k` for `claude-haiku-5-5`). |
| `ttlAwareCompaction` | `true` | Opportunistically compact idle sessions at a lower threshold once their prompt cache TTL has expired (zero warm-cache bust penalty). |
| `ttlThresholdTokens` | `150000` | Lower context threshold (`50,000` – `1,000,000`) applied once an idle session's prompt cache has expired. |
| `ttlMinutesOverride` | `0` | Cache TTL override in minutes (`0` – `180`; `0` = auto-detect: `60m` for Claude 1h cache, `5m` default). |
| `notifyOnCompact` | `true` | Show a desktop notification whenever Auto Compact triggers an automatic compaction. |
| `structuredFocusPrompt` | `true` | Append deterministic, provenance-isolated preservation anchors (user rules, edited files, failing tests, active goal) to `/compact` or `/compress` on focus-capable harnesses (`claude`, `omp`, `pi`, `hermes`). |
| `phaseAwareTriggers` | `true` | Compact early in the `85%–100%` soft band after passing tests/commits or stuck error loops, allow a 1-turn grace deferral during active debugging (never past pricing cliffs), and defer likely end-of-session turns to cache TTL expiry. |
| `adaptivePrefixThreshold` | `true` | Size each session's warm threshold as `clamp(observedPrefix + workingHeadroomTokens, 150k, 240k)` capped by model pricing cliffs instead of a fixed token count. |
| `workingHeadroomTokens` | `135000` | Working conversation headroom (`50,000` – `500,000`) added above each session's observed static system and tool prefix when adaptive prefix-relative sizing is active. |
| `ompUseBackgroundHandoff` | `false` | Send `/compact handoff` instead of blocking `/compact` for OMP sessions when `structuredFocusPrompt` is enabled. |
| `claudeIngressGuardrails` | `false` | Automatically add `limit: 400` to unbounded local Claude Code `Read` calls targeting files larger than `250 KB` via `agent.tool.before` (local Claude Code only). |

## Permissions & Privacy

- **100% local, zero network access.** Auto Compact never opens network sockets or sends any data off your machine.
- Transcript files and SQLite databases are opened **read-only** (JSONL files read only up to a `128 KB` head slice for pre-Compaction-#1 canonical anchors and a `512 KB` tail slice for live context/anchors).
- Requested Orca capabilities (unchanged in `v0.3.0`, 7 total): `agent:read`, `history:read`, `workspace:read`, `terminal:send`, `storage:own`, `settings:own`, `notifications:show`.

## Known Orca Limitations

- **Active workspace send policy:** Orca's `terminal:send` security policy only allows plugins to write to terminals inside the currently focused workspace. Auto Compact queues over-threshold idle sessions in background workspaces and flushes them automatically when their workspace becomes focused.
- **`agent.tool.before` hook scope:** Orca executes `agent.tool.before` synchronously only on local Claude Code sessions (other harnesses, WSL, and SSH sessions are unaffected when `claudeIngressGuardrails` is enabled).
- **Native Orca Chat tabs (including Antigravity):** Plugins cannot inspect or send commands to native chat tabs. Use each agent's built-in compaction settings or run `/compact` in the chat UI.

## Development

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
node scripts/validate-plugin.mjs --tag v0.3.0
node scripts/ci-test.mjs
orca plugin dev load . --approve <fingerprint> --json
```

## License

MIT — see [LICENSE](LICENSE).

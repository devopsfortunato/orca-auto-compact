// Auto Compact worker: watches CLI agent status & workspace focus changes, reads exact
// last-turn context tokens, model IDs, and cache TTL metadata from local & WSL transcripts
// across all supported Orca harnesses, protects model pricing cliffs, opportunistically
// compacts stale-cache idle sessions at a lower threshold, guards against prefix-floor
// thrashing and compaction loops, queues unfocused-workspace compactions until focused,
// and configures native Claude and Codex auto-compaction on launch.
import type { OrcaWorkerApi } from 'orca/worker'
import { readSessionContextTokens, type ContextReading } from './context_reader'
import type {
  AutoCompactSettings,
  CompactionRecord,
  Snapshot,
  TrackedSession
} from './protocol'

const STATE_KEY = 'autoCompactState'
const MAX_HISTORY = 20
const BACKFILL_WINDOW_MS = 30 * 60 * 1000
const BACKFILL_REFINE_WINDOW_MS = 5 * 60 * 1000
const POST_COMPACTION_FLOOR_WINDOW_MS = 10 * 60 * 1000
const MIN_DROP_DELTA_TOKENS = 5_000

/** Default prompt cache TTL (5 minutes) when provider metadata does not report a longer TTL. */
export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
/** Default interval (60 seconds) for the unref'd background stale-cache sweep. */
export const TTL_SWEEP_INTERVAL_MS = 60_000

/** Minimum working headroom above observed baseline / post-compaction floor to prevent thrashing. */
export const MIN_FLOOR_HEADROOM_TOKENS = 30_000

const COMPRESS_AGENTS = new Set(['hermes', 'gemini', 'qwen-code'])

export interface ModelCliffRule {
  pattern: RegExp
  cliffTokens: number
  safeCapTokens: number
  label: string
}

export const MODEL_CLIFF_RULES: readonly ModelCliffRule[] = [
  {
    pattern: /(?:^|[/:_-])gpt-6(?:[.\-_]|$)/i,
    cliffTokens: 272_000,
    safeCapTokens: 250_000,
    label: 'GPT-6 272k 2x cliff'
  },
  {
    pattern: /(?:^|[/:_-])grok-4\.7(?:[.\-_]|$)/i,
    cliffTokens: 200_000,
    safeCapTokens: 180_000,
    label: 'Grok 4.7 200k 2x cliff'
  },
  {
    pattern: /claude-haiku-5[-.]5/i,
    cliffTokens: 100_000,
    safeCapTokens: 85_000,
    label: 'Haiku 5.5 100k 5x cliff'
  }
]

const DEFAULTS: AutoCompactSettings = {
  enabled: true,
  thresholdTokens: 200_000,
  deltaTokens: 50_000,
  cooldownSeconds: 120,
  compactCommand: 'auto',
  agents: '',
  injectClaudeEnv: true,
  injectCodexFlag: true,
  respectModelCliffs: true,
  ttlAwareCompaction: true,
  ttlThresholdTokens: 150_000,
  ttlMinutesOverride: 0,
  notifyOnCompact: true
}

export interface SessionLedger {
  lastCompactedAt: number
  lastCompactedTokens: number
  count: number
  /** Lowest context token reading observed after the most recent compaction. */
  postCompactionMinTokens?: number | null
  /** True once context has been observed strictly below effectiveThreshold after the last compaction. */
  hasDippedBelowThreshold?: boolean
  /** Lowest baseline / post-compaction floor observed below threshold for this session. */
  observedFloorTokens?: number | null
}

export interface PendingCompaction {
  sessionId: string
  terminalId: string
  workspaceId: string | null
  agent: string
  title: string
  model: string | null
  tokens: number
  queuedAt: number
  reason: string
  staleCache?: boolean
}

interface PersistedState {
  bySession: Record<string, SessionLedger>
  history: CompactionRecord[]
  totalCompactions: number
  totalTokensTrimmed: number
  pending: Record<string, PendingCompaction>
  lastError: string | null
}

interface ListedSession {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  hostId?: string
  messageCount?: number
  totalTokens: number
  running: boolean
}

interface ListedAgent {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  sessionId?: string | null
  workspaceId?: string | null
}

export type ContextReader = (
  agent: string,
  sessionId: string,
  hostId?: string
) => Promise<ContextReading | null>

let activeContextReader: ContextReader = (agent, sessionId, hostId) =>
  readSessionContextTokens(agent, sessionId, hostId)

let activeSweepIntervalMs = TTL_SWEEP_INTERVAL_MS
const activeDeactivators = new Set<() => void>()

export function setContextReader(reader: ContextReader | null): void {
  activeContextReader =
    reader ?? ((agent, sessionId, hostId) => readSessionContextTokens(agent, sessionId, hostId))
}

export function setSweepIntervalMs(ms: number | null): void {
  activeSweepIntervalMs =
    typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.round(ms) : TTL_SWEEP_INTERVAL_MS
}

export function deactivate(): void {
  for (const fn of activeDeactivators) {
    try {
      fn()
    } catch {
      // Ignore cleanup failures during shutdown.
    }
  }
  activeDeactivators.clear()
}

export function resolveCompactCommand(agent: string, setting: string): string {
  const trimmed = setting.trim()
  if (trimmed && trimmed.toLowerCase() !== 'auto') return trimmed
  return COMPRESS_AGENTS.has(agent.toLowerCase()) ? '/compress' : '/compact'
}

export function getModelCliffCap(model: string | null | undefined): ModelCliffRule | null {
  if (!model) return null
  const normalized = model.trim()
  if (!normalized) return null
  for (const rule of MODEL_CLIFF_RULES) {
    if (rule.pattern.test(normalized)) return rule
  }
  return null
}

export function resolveObservedFloor(
  ledger: SessionLedger | undefined,
  baselineTokens?: number | null
): number | null {
  let floor: number | null = null
  const candidates = [ledger?.observedFloorTokens, baselineTokens]
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
      floor = floor === null ? Math.round(c) : Math.max(floor, Math.round(c))
    }
  }
  return floor
}

export function resolveCacheTtlMs(
  _agent: string,
  reading: Pick<ContextReading, 'cacheTtlSeconds'> | null | undefined,
  settings: Pick<AutoCompactSettings, 'ttlMinutesOverride'>
): number {
  if (
    typeof settings.ttlMinutesOverride === 'number' &&
    Number.isFinite(settings.ttlMinutesOverride) &&
    settings.ttlMinutesOverride > 0
  ) {
    return Math.round(settings.ttlMinutesOverride * 60_000)
  }
  if (
    typeof reading?.cacheTtlSeconds === 'number' &&
    Number.isFinite(reading.cacheTtlSeconds) &&
    reading.cacheTtlSeconds > 0
  ) {
    return Math.round(reading.cacheTtlSeconds * 1000)
  }
  return DEFAULT_CACHE_TTL_MS
}

export function isCacheExpired(
  lastTurnAt: number | null | undefined,
  ttlMs: number,
  now: number
): boolean {
  return (
    typeof lastTurnAt === 'number' &&
    Number.isFinite(lastTurnAt) &&
    lastTurnAt > 0 &&
    Number.isFinite(ttlMs) &&
    ttlMs > 0 &&
    now - lastTurnAt >= ttlMs
  )
}

export function resolveEffectiveThreshold(
  settings: AutoCompactSettings,
  model?: string | null,
  floorTokens?: number | null,
  cacheExpired = false
): {
  effectiveThreshold: number
  baseThreshold: number
  normalEffectiveThreshold: number
  cliffCapReason: string | null
  floorGuarded: boolean
  ttlLowered: boolean
} {
  let baseThreshold = settings.thresholdTokens
  let cliffCapReason: string | null = null
  let hardCliffCap: number | null = null
  if (settings.respectModelCliffs) {
    const cliff = getModelCliffCap(model)
    if (cliff) {
      hardCliffCap = cliff.safeCapTokens
      if (cliff.safeCapTokens < baseThreshold) {
        baseThreshold = cliff.safeCapTokens
        cliffCapReason = cliff.label
      }
    }
  }

  let safeMin: number | null = null
  if (typeof floorTokens === 'number' && Number.isFinite(floorTokens) && floorTokens > 0) {
    safeMin = Math.round(floorTokens) + MIN_FLOOR_HEADROOM_TOKENS
    // Never let prefix-floor guarding push effectiveThreshold above a model's hard pricing-cliff cap.
    if (hardCliffCap !== null) {
      safeMin = Math.min(safeMin, hardCliffCap)
    }
  }

  const normalEffectiveThreshold =
    safeMin !== null && safeMin > baseThreshold ? safeMin : baseThreshold

  let targetThreshold = baseThreshold
  if (settings.ttlAwareCompaction && cacheExpired) {
    targetThreshold = Math.min(baseThreshold, settings.ttlThresholdTokens)
    if (hardCliffCap !== null) {
      targetThreshold = Math.min(targetThreshold, hardCliffCap)
    }
  }

  let effectiveThreshold = targetThreshold
  let floorGuarded = false
  if (safeMin !== null && safeMin > effectiveThreshold) {
    effectiveThreshold = safeMin
    floorGuarded = true
  }
  if (hardCliffCap !== null) {
    effectiveThreshold = Math.min(effectiveThreshold, hardCliffCap)
  }

  const ttlLowered =
    Boolean(settings.ttlAwareCompaction && cacheExpired) &&
    effectiveThreshold < normalEffectiveThreshold

  return {
    effectiveThreshold,
    baseThreshold,
    normalEffectiveThreshold,
    cliffCapReason,
    floorGuarded,
    ttlLowered
  }
}

export function isSendableTerminalId(terminalId: string | null | undefined): terminalId is string {
  if (!terminalId) return false
  const trimmed = terminalId.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('structured-agent-session-')) return false
  // Non-terminal chat/raw pane identifiers like `repo::worktree@@chatId` are not valid terminal handles.
  if (trimmed.includes('::') && trimmed.includes('@@')) return false
  if (/[\s\r\n]/.test(trimmed)) return false
  return true
}

interface ShellTokenSpan {
  text: string
  raw: string
  start: number
  end: number
  quote: "'" | '"' | null
}

/** Tokenize a shell command segment with character spans, respecting quotes and backslash escapes. */
function tokenizeShellSpans(input: string): ShellTokenSpan[] {
  const tokens: ShellTokenSpan[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let tokenQuote: "'" | '"' | null = null
  let tokenStart = -1

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        i += 1
        current += input[i]
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      if (tokenStart === -1) {
        tokenStart = i
        tokenQuote = ch
      } else {
        tokenQuote = null
      }
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (tokenStart !== -1) {
        const raw = input.slice(tokenStart, i)
        const wholeQuoted =
          tokenQuote !== null && raw.length >= 2 && raw[0] === tokenQuote && raw[raw.length - 1] === tokenQuote
            ? tokenQuote
            : null
        tokens.push({ text: current, raw, start: tokenStart, end: i, quote: wholeQuoted })
        current = ''
        tokenStart = -1
        tokenQuote = null
      }
      continue
    }
    if (tokenStart === -1) tokenStart = i
    current += ch
  }
  if (tokenStart !== -1) {
    const raw = input.slice(tokenStart)
    const wholeQuoted =
      tokenQuote !== null && raw.length >= 2 && raw[0] === tokenQuote && raw[raw.length - 1] === tokenQuote
        ? tokenQuote
        : null
    tokens.push({ text: current, raw, start: tokenStart, end: input.length, quote: wholeQuoted })
  }
  return tokens
}

function getExecutableBasename(token: string): string {
  const idx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'))
  return (idx >= 0 ? token.slice(idx + 1) : token).toLowerCase()
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

function resolveSegmentCommandIndex(tokens: readonly ShellTokenSpan[]): number {
  let idx = 0
  // Skip PowerShell call operator `&` at segment start.
  if (idx < tokens.length && tokens[idx].text === '&') idx += 1
  // Skip leading POSIX env assignments `FOO=bar`.
  while (idx < tokens.length && isEnvAssignment(tokens[idx].text)) idx += 1
  // Skip `env` wrapper and its options/assignments.
  if (idx < tokens.length && getExecutableBasename(tokens[idx].text) === 'env') {
    idx += 1
    while (idx < tokens.length) {
      const t = tokens[idx].text
      if (t === '--') {
        idx += 1
        break
      }
      if (t === '-u' || t === '--unset' || t === '-C' || t === '--chdir') {
        idx += 2
        continue
      }
      if (t.startsWith('-') || isEnvAssignment(t)) {
        idx += 1
        continue
      }
      break
    }
  }
  return idx
}

function isCodexExecutableName(basename: string): boolean {
  return /^codex(?:\.exe|\.cmd|\.bat)?$/i.test(basename)
}

function findShellWrapperInnerToken(
  tokens: readonly ShellTokenSpan[],
  cmdIdx: number
): ShellTokenSpan | null {
  const exe = getExecutableBasename(tokens[cmdIdx].text)
  const isPowerShell = /^(?:powershell|pwsh)(?:\.exe)?$/i.test(exe)
  const isCmd = /^cmd(?:\.exe)?$/i.test(exe)
  const isPosixShell = /^(?:bash|sh|zsh|dash|fish)(?:\.exe)?$/i.test(exe)
  if (!isPowerShell && !isCmd && !isPosixShell) return null

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const low = tokens[i].text.toLowerCase()
    const isCommandFlag =
      (isPowerShell && (low === '-command' || low === '-c')) ||
      (isCmd && (low === '/c' || low === '/k')) ||
      (isPosixShell && /^-[a-z]*c[a-z]*$/.test(low))
    if (isCommandFlag && i + 1 < tokens.length) {
      const candidate = tokens[i + 1]
      if (candidate.quote !== null && candidate.raw.length >= 2) {
        return candidate
      }
      return null
    }
  }
  return null
}

interface CommandSegment {
  start: number
  end: number
  doubleDashIdx: number | null
}

/** Splits a command string into top-level shell segments outside quotes (`&&`, `||`, `;`, `|`, trailing/infix `&`). */
function splitShellSegments(trimmed: string): CommandSegment[] {
  let quote: "'" | '"' | null = null
  let segStart = 0
  let segHasToken = false
  const segments: CommandSegment[] = []
  let currentDoubleDash: number | null = null

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 1
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      segHasToken = true
      continue
    }
    // Standalone `--` delimiter outside quotes.
    if (
      currentDoubleDash === null &&
      ch === '-' &&
      trimmed[i + 1] === '-' &&
      (i === segStart || /\s/.test(trimmed[i - 1])) &&
      (i + 2 === trimmed.length || /\s/.test(trimmed[i + 2]))
    ) {
      currentDoubleDash = i
      segHasToken = true
      i += 1
      continue
    }
    // `&&` or `||`
    if ((ch === '&' && trimmed[i + 1] === '&') || (ch === '|' && trimmed[i + 1] === '|')) {
      segments.push({ start: segStart, end: i, doubleDashIdx: currentDoubleDash })
      i += 1
      segStart = i + 1
      segHasToken = false
      currentDoubleDash = null
      continue
    }
    // `;` or `|`
    if (ch === ';' || ch === '|') {
      segments.push({ start: segStart, end: i, doubleDashIdx: currentDoubleDash })
      segStart = i + 1
      segHasToken = false
      currentDoubleDash = null
      continue
    }
    // Single `&` background/command separator (not PowerShell prefix `& cmd` and not redirection `2>&1`).
    if (ch === '&' && segHasToken) {
      const prev = i > 0 ? trimmed[i - 1] : ''
      if (prev !== '>' && prev !== '<') {
        segments.push({ start: segStart, end: i, doubleDashIdx: currentDoubleDash })
        segStart = i + 1
        segHasToken = false
        currentDoubleDash = null
        continue
      }
    }
    if (!/\s/.test(ch)) {
      segHasToken = true
    }
  }
  segments.push({ start: segStart, end: trimmed.length, doubleDashIdx: currentDoubleDash })
  return segments
}

/** Extracts an explicitly configured `--model`, `-m`, or `-c model=...` argument from a launch command. */
export function extractLaunchModel(command: string, depth = 0): string | null {
  if (depth > 2) return null
  const trimmed = command.trim()
  if (!trimmed) return null
  for (const seg of splitShellSegments(trimmed)) {
    const segSlice = trimmed.slice(seg.start, seg.end)
    const tokens = tokenizeShellSpans(segSlice)
    if (tokens.length === 0) continue
    const cmdIdx = resolveSegmentCommandIndex(tokens)
    if (cmdIdx < tokens.length) {
      const inner = findShellWrapperInnerToken(tokens, cmdIdx)
      if (inner) {
        const innerModel = extractLaunchModel(segSlice.slice(inner.start + 1, inner.end - 1), depth + 1)
        if (innerModel) return innerModel
      }
    }
    for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i].text
      if (tok === '--') break
      if ((tok === '--model' || tok === '-m') && i + 1 < tokens.length) {
        const next = tokens[i + 1].text.trim()
        if (next && !next.startsWith('-')) return next
      }
      if (tok.startsWith('--model=')) {
        const val = tok.slice('--model='.length).trim()
        if (val) return val
      }
      if (tok.startsWith('-m=')) {
        const val = tok.slice('-m='.length).trim()
        if (val) return val
      }
      if ((tok === '-c' || tok === '--config') && i + 1 < tokens.length) {
        const kv = tokens[i + 1].text.trim()
        const m = /^model\s*=\s*["']?([^"'\s]+)["']?$/i.exec(kv)
        if (m) return m[1]
      }
      if (tok.startsWith('--config=')) {
        const kv = tok.slice('--config='.length).trim()
        const m = /^model\s*=\s*["']?([^"'\s]+)["']?$/i.exec(kv)
        if (m) return m[1]
      }
    }
  }
  return null
}

/**
 * Appends `-c model_auto_compact_token_limit=<thresholdTokens>` to a Codex launch command
 * while matching `codex` strictly as the command executable token, respecting shell quoting,
 * shell wrappers (`powershell -Command "..."`, `cmd /c "..."`, `bash -lc "..."`), standalone
 * `--` delimiters, and chained/background commands (`&&`, `||`, `;`, `|`, `&`).
 * Leaves the command untouched if `model_auto_compact_token_limit` is already configured or
 * if no unambiguous `codex` command executable is found.
 */
export function injectCodexCompactFlag(command: string, thresholdTokens: number, depth = 0): string {
  if (depth > 2) return command
  const trimmed = command.trim()
  if (!trimmed) return command
  if (/(?:^|[\s"'=])model_auto_compact_token_limit\s*=/i.test(trimmed)) {
    return command
  }
  const flag = `-c model_auto_compact_token_limit=${Math.round(thresholdTokens)}`
  const segments = splitShellSegments(trimmed)

  for (const seg of segments) {
    const segSlice = trimmed.slice(seg.start, seg.end)
    const tokens = tokenizeShellSpans(segSlice)
    if (tokens.length === 0) continue
    const cmdIdx = resolveSegmentCommandIndex(tokens)
    if (cmdIdx >= tokens.length) continue
    const exeBase = getExecutableBasename(tokens[cmdIdx].text)

    // Case 1: Direct `codex` / `codex.exe` / `codex.cmd` executable in this segment.
    if (isCodexExecutableName(exeBase)) {
      if (seg.doubleDashIdx !== null) {
        const before = trimmed.slice(0, seg.doubleDashIdx).trimEnd()
        const after = trimmed.slice(seg.doubleDashIdx)
        return `${before} ${flag} ${after}`
      }
      const trailingWsLen = segSlice.length - segSlice.trimEnd().length
      const insertAt = seg.end - trailingWsLen
      return `${trimmed.slice(0, insertAt)} ${flag}${trimmed.slice(insertAt)}`
    }

    // Case 2: Shell wrapper with a quoted inner command (e.g. `powershell -Command "codex ..."`).
    const innerTok = findShellWrapperInnerToken(tokens, cmdIdx)
    if (innerTok) {
      const innerRaw = segSlice.slice(innerTok.start + 1, innerTok.end - 1)
      const updatedInner = injectCodexCompactFlag(innerRaw, thresholdTokens, depth + 1)
      if (updatedInner !== innerRaw) {
        const absInnerStart = seg.start + innerTok.start + 1
        const absInnerEnd = seg.start + innerTok.end - 1
        return `${trimmed.slice(0, absInnerStart)}${updatedInner}${trimmed.slice(absInnerEnd)}`
      }
    }
  }

  // No unambiguous `codex` command executable found -> leave command untouched rather than corrupting wrappers.
  return command
}

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

function asInt(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  return Math.max(min, Math.min(max, Math.round(v)))
}

function asStr(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback
}

function parseSettings(raw: Record<string, unknown>): AutoCompactSettings {
  return {
    enabled: asBool(raw.enabled, DEFAULTS.enabled),
    thresholdTokens: asInt(raw.thresholdTokens, DEFAULTS.thresholdTokens, 20_000, 2_000_000),
    deltaTokens: asInt(raw.deltaTokens, DEFAULTS.deltaTokens, 0, 1_000_000),
    cooldownSeconds: asInt(raw.cooldownSeconds, DEFAULTS.cooldownSeconds, 10, 3600),
    compactCommand: asStr(raw.compactCommand, DEFAULTS.compactCommand).trim() || DEFAULTS.compactCommand,
    agents: asStr(raw.agents, DEFAULTS.agents),
    injectClaudeEnv: asBool(raw.injectClaudeEnv, DEFAULTS.injectClaudeEnv),
    injectCodexFlag: asBool(raw.injectCodexFlag, DEFAULTS.injectCodexFlag),
    respectModelCliffs: asBool(raw.respectModelCliffs, DEFAULTS.respectModelCliffs),
    ttlAwareCompaction: asBool(raw.ttlAwareCompaction, DEFAULTS.ttlAwareCompaction),
    ttlThresholdTokens: asInt(raw.ttlThresholdTokens, DEFAULTS.ttlThresholdTokens, 50_000, 1_000_000),
    ttlMinutesOverride: asInt(raw.ttlMinutesOverride, DEFAULTS.ttlMinutesOverride, 0, 180),
    notifyOnCompact: asBool(raw.notifyOnCompact, DEFAULTS.notifyOnCompact)
  }
}

export function formatK(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  return `${Math.round(tokens / 1000)}k`
}

function agentAllowed(agent: string, allowList: string): boolean {
  const kind = agent.toLowerCase()
  if (kind === 'antigravity') return false
  const entries = allowList
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  if (entries.length === 0) return true
  return entries.includes(kind)
}

function isIdle(state: string): boolean {
  return state === 'waiting' || state === 'done'
}

export function shouldCompact(
  contextTokens: number | null,
  ledger: SessionLedger | undefined,
  settings: AutoCompactSettings,
  now: number,
  options?: { model?: string | null; baselineTokens?: number | null; cacheExpired?: boolean }
): boolean {
  if (!settings.enabled || contextTokens === null) return false
  const floorTokens = resolveObservedFloor(ledger, options?.baselineTokens)
  const { effectiveThreshold } = resolveEffectiveThreshold(
    settings,
    options?.model,
    floorTokens,
    Boolean(options?.cacheExpired)
  )
  if (contextTokens < effectiveThreshold) return false
  if (!ledger || ledger.count === 0) return true
  if (now - ledger.lastCompactedAt < settings.cooldownSeconds * 1000) return false
  // Allow re-compacting once context genuinely dipped strictly below effectiveThreshold after
  // the last compaction and climbed back over it. Checking postCompactionMinTokens prevents
  // a session that dropped only under the fresh threshold (e.g. 200k -> 155k) from looping
  // every TTL window once cache expires and effectiveThreshold drops to 150k.
  const dippedBelowEffective =
    Boolean(ledger.hasDippedBelowThreshold) &&
    (ledger.postCompactionMinTokens == null || ledger.postCompactionMinTokens < effectiveThreshold)
  if (dippedBelowEffective) return true
  // Otherwise (e.g. a weak compaction that left context above threshold):
  // if deltaTokens === 0, require a real dip below threshold first so a flat context cannot
  // infinite-loop every cooldown; otherwise require growth >= deltaTokens above lastCompactedTokens.
  if (settings.deltaTokens <= 0) return false
  return contextTokens - ledger.lastCompactedTokens >= settings.deltaTokens
}

/**
 * Updates per-session dip/floor tracking and backfills `tokensAfter` on recent compaction
 * records when a post-compaction context drop is observed. Returns true if state changed.
 */
export function observeSessionContext(
  state: PersistedState,
  args: {
    sessionId: string
    contextTokens: number | null
    effectiveThreshold: number
    baseThreshold: number
    baselineTokens?: number | null
    messageCount?: number
    now: number
  }
): boolean {
  const { sessionId, contextTokens, effectiveThreshold, baseThreshold, baselineTokens, messageCount, now } = args
  if (contextTokens === null || contextTokens <= 0) return false
  let dirty = false
  let ledger = state.bySession[sessionId]

  // Record early-session baseline or harness-reported static non-message floor.
  const explicitBaseline =
    typeof baselineTokens === 'number' && Number.isFinite(baselineTokens) && baselineTokens > 0
      ? Math.round(baselineTokens)
      : null
  const earlyBaseline =
    typeof messageCount === 'number' && messageCount > 0 && messageCount <= 4 && contextTokens < baseThreshold
      ? contextTokens
      : null

  if (ledger && ledger.count > 0) {
    if (contextTokens < ledger.lastCompactedTokens || contextTokens < effectiveThreshold) {
      const prevMin = ledger.postCompactionMinTokens
      if (prevMin == null || contextTokens < prevMin) {
        ledger.postCompactionMinTokens = contextTokens
        dirty = true
      }
    }
    if (contextTokens < effectiveThreshold) {
      if (!ledger.hasDippedBelowThreshold) {
        ledger.hasDippedBelowThreshold = true
        dirty = true
      }
      // Only record observedFloorTokens from a genuine post-compaction drop reading
      // (shortly after compaction AND strictly below 75% of both threshold and pre-compaction count)
      // so a session that dropped to 90k and worked back up to 175k before going idle can NEVER
      // poison observedFloorTokens and push effectiveThreshold above a model cliff or threshold.
      const genuineFloorCutoff = Math.min(effectiveThreshold * 0.75, ledger.lastCompactedTokens * 0.75)
      const withinFloorWindow =
        ledger.lastCompactedAt > 0 &&
        now - ledger.lastCompactedAt >= 0 &&
        now - ledger.lastCompactedAt <= POST_COMPACTION_FLOOR_WINDOW_MS
      if (withinFloorWindow && contextTokens < genuineFloorCutoff) {
        const prevFloor = ledger.observedFloorTokens
        if (prevFloor == null || contextTokens < prevFloor) {
          ledger.observedFloorTokens = contextTokens
          dirty = true
        }
      }
    }
    if (explicitBaseline !== null) {
      const prevFloor = ledger.observedFloorTokens
      if (prevFloor == null || explicitBaseline < prevFloor) {
        ledger.observedFloorTokens = explicitBaseline
        dirty = true
      }
    }
  } else if (explicitBaseline !== null || earlyBaseline !== null) {
    const candidateFloor = explicitBaseline ?? earlyBaseline!
    if (!ledger) {
      ledger = {
        lastCompactedAt: 0,
        lastCompactedTokens: 0,
        count: 0,
        observedFloorTokens: candidateFloor
      }
      state.bySession[sessionId] = ledger
      dirty = true
    } else if (ledger.observedFloorTokens == null || candidateFloor < ledger.observedFloorTokens) {
      ledger.observedFloorTokens = candidateFloor
      dirty = true
    }
  }

  // Backfill `tokensAfter` on the most recent matching CompactionRecord when context drops.
  const recentRec = state.history.find(
    (rec) => rec.sessionId === sessionId && rec.tokens > 0 && now - rec.at >= 0 && now - rec.at <= BACKFILL_WINDOW_MS
  )
  if (recentRec) {
    const drop = recentRec.tokens - contextTokens
    const meaningfulDrop = drop >= MIN_DROP_DELTA_TOKENS || contextTokens <= recentRec.tokens * 0.9
    if (drop > 0 && meaningfulDrop) {
      if (recentRec.tokensAfter == null) {
        recentRec.tokensAfter = contextTokens
        state.totalTokensTrimmed += drop
        dirty = true
      } else if (now - recentRec.at <= BACKFILL_REFINE_WINDOW_MS && contextTokens < recentRec.tokensAfter) {
        const extraTrim = recentRec.tokensAfter - contextTokens
        recentRec.tokensAfter = contextTokens
        state.totalTokensTrimmed += extraTrim
        dirty = true
      }
    }
  }

  return dirty
}

async function readState(orca: OrcaWorkerApi): Promise<PersistedState> {
  const raw = await orca.storage.get(STATE_KEY)
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const bySession =
      obj.bySession && typeof obj.bySession === 'object' && !Array.isArray(obj.bySession)
        ? (obj.bySession as Record<string, SessionLedger>)
        : {}
    const history = Array.isArray(obj.history) ? (obj.history as CompactionRecord[]) : []
    const totalCompactions = typeof obj.totalCompactions === 'number' ? obj.totalCompactions : history.length
    const totalTokensTrimmed =
      typeof obj.totalTokensTrimmed === 'number' && Number.isFinite(obj.totalTokensTrimmed)
        ? Math.max(0, Math.round(obj.totalTokensTrimmed))
        : history.reduce(
            (acc, rec) => acc + (rec.tokensAfter != null && rec.tokens > rec.tokensAfter ? rec.tokens - rec.tokensAfter : 0),
            0
          )
    const pending =
      obj.pending && typeof obj.pending === 'object' && !Array.isArray(obj.pending)
        ? (obj.pending as Record<string, PendingCompaction>)
        : {}
    const lastError = typeof obj.lastError === 'string' && obj.lastError.trim() ? obj.lastError : null
    return { bySession, history, totalCompactions, totalTokensTrimmed, pending, lastError }
  }
  return {
    bySession: {},
    history: [],
    totalCompactions: 0,
    totalTokensTrimmed: 0,
    pending: {},
    lastError: null
  }
}

async function writeState(orca: OrcaWorkerApi, state: PersistedState): Promise<void> {
  await orca.storage.set(STATE_KEY, {
    bySession: state.bySession,
    history: state.history.slice(0, MAX_HISTORY),
    totalCompactions: state.totalCompactions,
    totalTokensTrimmed: state.totalTokensTrimmed,
    pending: state.pending,
    lastError: state.lastError
  } as unknown as Record<string, never>)
}

async function listSessionsSafe(
  orca: OrcaWorkerApi,
  workspaceId?: string
): Promise<ListedSession[]> {
  try {
    const params = workspaceId ? { workspaceId, limit: 50 } : { limit: 50 }
    const res = await orca.host.call('agent.listSessions', params)
    return Array.isArray(res.sessions) ? res.sessions : []
  } catch (err) {
    orca.log(`agent.listSessions failed: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

async function listAgentsForWorkspaceSafe(
  orca: OrcaWorkerApi,
  workspaceId?: string
): Promise<ListedAgent[]> {
  try {
    const res = workspaceId
      ? await orca.host.call('agents.list', { workspaceId })
      : await orca.host.call('agents.list')
    const list = Array.isArray(res.agents) ? res.agents : []
    return list.map((a) => ({ ...a, workspaceId: workspaceId ?? null }))
  } catch (err) {
    // agents.list({ workspaceId }) rejects if a workspace was closed or unknown; stay quiet unless focused call failed.
    if (!workspaceId) {
      orca.log(`agents.list failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    return []
  }
}

/**
 * Lists live agents across the focused workspace AND every unique workspaceId present
 * among running sessions so background-workspace sessions still resolve real terminalId & state.
 */
async function listAllAgentsSafe(
  orca: OrcaWorkerApi,
  sessions: readonly ListedSession[],
  focusedWorkspaceId: string | null
): Promise<ListedAgent[]> {
  const workspaceIds = new Set<string>()
  for (const s of sessions) {
    if (s.running && s.workspaceId) workspaceIds.add(s.workspaceId)
  }

  const calls: Promise<ListedAgent[]>[] = [
    listAgentsForWorkspaceSafe(orca).then((rows) =>
      rows.map((r) => ({ ...r, workspaceId: r.workspaceId ?? focusedWorkspaceId }))
    )
  ]
  for (const wsId of workspaceIds) {
    calls.push(listAgentsForWorkspaceSafe(orca, wsId))
  }

  const results = await Promise.all(calls)
  const merged: ListedAgent[] = []
  const bySession = new Map<string, number>()
  const byTerminal = new Map<string, number>()

  for (const batch of results) {
    for (const a of batch) {
      const existingIdx =
        (a.sessionId ? bySession.get(a.sessionId) : undefined) ??
        (a.terminalId ? byTerminal.get(a.terminalId) : undefined)

      if (existingIdx !== undefined) {
        const prev = merged[existingIdx]
        merged[existingIdx] = {
          ...prev,
          terminalId: prev.terminalId ?? a.terminalId,
          workspaceId: prev.workspaceId ?? a.workspaceId,
          title: prev.title ?? a.title,
          agent: prev.agent ?? a.agent,
          sessionId: prev.sessionId ?? a.sessionId
        }
        if (merged[existingIdx].sessionId) bySession.set(merged[existingIdx].sessionId!, existingIdx)
        if (merged[existingIdx].terminalId) byTerminal.set(merged[existingIdx].terminalId!, existingIdx)
      } else {
        const idx = merged.length
        merged.push(a)
        if (a.sessionId) bySession.set(a.sessionId, idx)
        if (a.terminalId) byTerminal.set(a.terminalId, idx)
      }
    }
  }

  return merged
}

function isNonRetryableTerminalError(errMsg: string): boolean {
  return /\b(not found|no such terminal|not a terminal|does not exist|unrecognized|closed|invalid terminal|non-pty|chat pane)\b/i.test(
    errMsg
  )
}

function computeCacheTtlState(
  agent: string,
  reading: ContextReading | null | undefined,
  settings: AutoCompactSettings,
  now: number
): { cacheTtlMs: number; cacheTtlSeconds: number; cacheStale: boolean } {
  const cacheTtlMs = resolveCacheTtlMs(agent, reading, settings)
  const cacheTtlSeconds = Math.round(cacheTtlMs / 1000)
  const cacheStale = isCacheExpired(reading?.lastTurnAt ?? null, cacheTtlMs, now)
  return { cacheTtlMs, cacheTtlSeconds, cacheStale }
}

export default function activate(orca: OrcaWorkerApi): void {
  let cachedSettings: AutoCompactSettings = { ...DEFAULTS }
  let hasFocusState = false
  let focusedWorkspaceId: string | null = null
  let focusedTerminalIds = new Set<string>()
  let disposed = false
  let sweepRunning = false
  const inflight = new Set<string>()
  let stateQueue: Promise<unknown> = Promise.resolve()

  function readFreshState(): Promise<PersistedState> {
    return stateQueue.then(() => readState(orca))
  }

  function mutateState<T>(fn: (state: PersistedState) => { dirty: boolean; value: T }): Promise<T> {
    const next = stateQueue.then(async () => {
      const state = await readState(orca)
      const { dirty, value } = fn(state)
      if (dirty) {
        if (Object.keys(state.pending).length === 0 && state.lastError?.startsWith('Deferred ')) {
          state.lastError = null
        }
        await writeState(orca, state)
      }
      return value
    })
    stateQueue = next.catch(() => {})
    return next
  }

  async function loadSettings(): Promise<AutoCompactSettings> {
    const raw = await orca.settings.get()
    cachedSettings = parseSettings(raw)
    return cachedSettings
  }

  // Prime cachedSettings immediately on startup so agent.launch.before never races with DEFAULTS.
  let settingsReady: Promise<AutoCompactSettings> = loadSettings().catch(() => cachedSettings)

  async function primeFocusContext(): Promise<void> {
    if (!orca.host.has('workspace.readContext')) return
    try {
      const ctx = await orca.host.call('workspace.readContext')
      hasFocusState = true
      focusedWorkspaceId = ctx?.workspaceId ?? null
      focusedTerminalIds = new Set((ctx?.terminals ?? []).map((t) => t.id))
    } catch {
      // Ignore if unavailable or ungranted in minimal mock environments.
    }
  }

  async function updateStatusBar(
    settings: AutoCompactSettings,
    totalCompactions: number,
    pendingCount: number,
    totalTokensTrimmed: number
  ): Promise<void> {
    try {
      const suffix = pendingCount > 0 ? ` (${pendingCount})` : ''
      const trimNote = totalTokensTrimmed > 0 ? `, ${formatK(totalTokensTrimmed)} trimmed` : ''
      const pendingNote = pendingCount > 0 ? `, ${pendingCount} waiting for focus` : ''
      const ttlNote = settings.ttlAwareCompaction
        ? `, stale cache ${formatK(settings.ttlThresholdTokens)}`
        : ''
      await orca.host.call('statusBar.update', {
        id: 'auto-compact-status',
        text: settings.enabled ? `Auto-Compact ${formatK(settings.thresholdTokens)}${suffix}` : 'Auto-Compact Off',
        tone: !settings.enabled ? 'warning' : pendingCount > 0 ? 'accent' : 'neutral',
        tooltip: settings.enabled
          ? `Auto-compacting idle CLI sessions at ${settings.thresholdTokens.toLocaleString()} context tokens (${totalCompactions} run${trimNote}${ttlNote}${pendingNote})`
          : 'Auto Compact is paused — click to enable'
      })
    } catch {
      // Status bar is desktop-only; ignore when unavailable.
    }
  }

  async function buildSnapshot(): Promise<Snapshot> {
    const [settings, sessions] = await Promise.all([loadSettings(), listSessionsSafe(orca)])
    const agents = await listAllAgentsSafe(orca, sessions, focusedWorkspaceId)
    const now = Date.now()

    const agentBySession = new Map<string, ListedAgent>()
    for (const a of agents) {
      if (a.sessionId) agentBySession.set(a.sessionId, a)
    }

    const runningCli = sessions.filter((s) => {
      if (!s.running) return false
      const live = agentBySession.get(s.sessionId)
      if (s.agent.toLowerCase() === 'antigravity' && !live?.terminalId) return false
      return true
    })
    const runningIds = new Set(runningCli.map((s) => s.sessionId))

    const readings = await Promise.all(
      runningCli.map((s) => activeContextReader(s.agent, s.sessionId, s.hostId))
    )

    return mutateState((state) => {
      let dirty = false
      // Prune stale pending entries for sessions that are no longer running.
      for (const sid of Object.keys(state.pending)) {
        if (!runningIds.has(sid)) {
          delete state.pending[sid]
          dirty = true
        }
      }

      const tracked: TrackedSession[] = runningCli.map((s, idx) => {
        const live = agentBySession.get(s.sessionId)
        const reading = readings[idx]
        const contextTokens = reading?.contextTokens ?? null
        const model = reading?.model ?? null
        const wsId = s.workspaceId ?? live?.workspaceId ?? null
        const terminalId = live?.terminalId ?? null
        const { cacheTtlSeconds, cacheStale } = computeCacheTtlState(s.agent, reading, settings, now)
        const reportedTtlSeconds =
          reading !== null || settings.ttlMinutesOverride > 0 ? cacheTtlSeconds : null
        const floorBefore = resolveObservedFloor(state.bySession[s.sessionId], reading?.baselineTokens)
        const preThreshold = resolveEffectiveThreshold(settings, model, floorBefore, cacheStale)

        if (
          observeSessionContext(state, {
            sessionId: s.sessionId,
            contextTokens,
            effectiveThreshold: preThreshold.effectiveThreshold,
            baseThreshold: preThreshold.baseThreshold,
            baselineTokens: reading?.baselineTokens,
            messageCount: s.messageCount,
            now
          })
        ) {
          dirty = true
        }

        const ledger = state.bySession[s.sessionId]
        const floorTokens = resolveObservedFloor(ledger, reading?.baselineTokens)
        const { effectiveThreshold, cliffCapReason, floorGuarded, ttlLowered } = resolveEffectiveThreshold(
          settings,
          model,
          floorTokens,
          cacheStale
        )
        const overThreshold = contextTokens !== null && contextTokens >= effectiveThreshold

        // Clear pending entry if context has dropped below effective threshold.
        if (state.pending[s.sessionId] && !overThreshold) {
          delete state.pending[s.sessionId]
          dirty = true
        }

        const inFocusedWorkspace = hasFocusState
          ? (terminalId !== null && focusedTerminalIds.has(terminalId)) ||
            (wsId !== null && focusedWorkspaceId !== null && wsId === focusedWorkspaceId)
          : null

        return {
          sessionId: s.sessionId,
          agent: s.agent,
          title: s.title || s.sessionId,
          workspaceId: wsId,
          model,
          contextTokens,
          contextWindow: reading?.contextWindow ?? null,
          effectiveThreshold,
          cliffCapReason,
          floorGuarded,
          ttlLowered,
          cacheStale,
          cacheTtlSeconds: reportedTtlSeconds,
          estimated: Boolean(reading?.estimated),
          lastTurnAt: reading?.lastTurnAt ?? null,
          compactCommand: resolveCompactCommand(s.agent, settings.compactCommand),
          terminalId,
          state: live?.state ?? 'unknown',
          inFocusedWorkspace,
          pending: Boolean(state.pending[s.sessionId]),
          compactionCount: ledger?.count ?? 0,
          lastCompactedAt: ledger?.lastCompactedAt ?? null,
          overThreshold
        }
      })

      if (dirty && Object.keys(state.pending).length === 0 && state.lastError?.startsWith('Deferred ')) {
        state.lastError = null
      }

      tracked.sort((a, b) => (b.contextTokens ?? -1) - (a.contextTokens ?? -1))

      return {
        dirty,
        value: {
          settings,
          sessions: tracked,
          history: state.history,
          totalCompactions: state.totalCompactions,
          pendingCount: Object.keys(state.pending).length,
          totalTokensTrimmed: state.totalTokensTrimmed,
          lastError: state.lastError
        }
      }
    })
  }

  async function broadcast(): Promise<Snapshot> {
    const snapshot = await buildSnapshot()
    await updateStatusBar(
      snapshot.settings,
      snapshot.totalCompactions,
      snapshot.pendingCount,
      snapshot.totalTokensTrimmed
    )
    orca.panels.post('autoCompact.updated', snapshot)
    return snapshot
  }

  async function queuePending(entry: PendingCompaction): Promise<void> {
    await mutateState((state) => {
      state.pending[entry.sessionId] = entry
      state.lastError = entry.reason
      return { dirty: true, value: undefined }
    })
    orca.log(entry.reason)
  }

  async function recordError(message: string): Promise<void> {
    await mutateState((state) => {
      state.lastError = message
      return { dirty: true, value: undefined }
    })
    orca.log(message)
  }

  async function triggerCompact(args: {
    terminalId: string
    sessionId: string
    workspaceId?: string | null
    agent: string
    title: string
    model?: string | null
    baselineTokens?: number | null
    cacheExpired?: boolean
    staleCache?: boolean
    tokens: number
    trigger: 'auto' | 'manual'
    settings: AutoCompactSettings
  }): Promise<{ sent: boolean; deferred?: boolean; reason?: string }> {
    const lockKey = args.sessionId || args.terminalId
    if (inflight.has(lockKey)) return { sent: false, reason: 'Compaction already in flight.' }
    inflight.add(lockKey)

    const command = resolveCompactCommand(args.agent, args.settings.compactCommand)
    const staleTag = args.staleCache ? ' (stale cache)' : ''
    try {
      // Re-verify against fresh persisted state inside the per-session lock so overlapping
      // workspace.changed / agent.status.changed / sweep events can never double-send `/compact`.
      if (args.trigger === 'auto') {
        const freshState = await readFreshState()
        if (
          !shouldCompact(args.tokens, freshState.bySession[args.sessionId], args.settings, Date.now(), {
            model: args.model,
            baselineTokens: args.baselineTokens,
            cacheExpired: args.cacheExpired
          })
        ) {
          return { sent: false, reason: 'Already compacted or below threshold.' }
        }
      }

      if (!isSendableTerminalId(args.terminalId) && !focusedTerminalIds.has(args.terminalId)) {
        const reason = `Skipped ${args.title}: non-PTY or invalid terminal ID (${args.terminalId}).`
        await recordError(reason)
        return { sent: false, reason }
      }

      // Proactive focus-aware check when workspace focus state is known.
      if (hasFocusState) {
        const inFocusedTerms = focusedTerminalIds.has(args.terminalId)
        const inFocusedWs =
          Boolean(args.workspaceId && focusedWorkspaceId && args.workspaceId === focusedWorkspaceId)

        if (!inFocusedTerms) {
          if (args.workspaceId && focusedWorkspaceId && !inFocusedWs) {
            const reason = `Deferred ${args.title} (${formatK(args.tokens)}${staleTag}): workspace unfocused — will auto-compact when focused.`
            if (args.trigger === 'auto') {
              await queuePending({
                sessionId: args.sessionId,
                terminalId: args.terminalId,
                workspaceId: args.workspaceId,
                agent: args.agent,
                title: args.title,
                model: args.model ?? null,
                tokens: args.tokens,
                queuedAt: Date.now(),
                reason,
                ...(args.staleCache ? { staleCache: true } : {})
              })
              return { sent: false, deferred: true, reason }
            }
            await recordError(reason)
            return { sent: false, reason }
          }
          if (inFocusedWs && focusedTerminalIds.size > 0) {
            const reason = `Skipped ${args.title}: pane is not an active PTY terminal in the focused workspace.`
            await recordError(reason)
            return { sent: false, reason }
          }
        }
      }

      let res: { accepted: boolean }
      try {
        res = await orca.host.call('terminal.sendText', {
          terminalId: args.terminalId,
          text: command,
          enter: true
        })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        if (args.trigger === 'auto' && !isNonRetryableTerminalError(errMsg)) {
          const reason = `Deferred ${args.title} (${formatK(args.tokens)}${staleTag}): waiting for workspace focus (${errMsg}).`
          await queuePending({
            sessionId: args.sessionId,
            terminalId: args.terminalId,
            workspaceId: args.workspaceId ?? null,
            agent: args.agent,
            title: args.title,
            model: args.model ?? null,
            tokens: args.tokens,
            queuedAt: Date.now(),
            reason,
            ...(args.staleCache ? { staleCache: true } : {})
          })
          return { sent: false, deferred: true, reason }
        }
        const reason = `terminal.sendText failed for ${args.title}: ${errMsg}`
        await recordError(reason)
        return { sent: false, reason }
      }

      if (!res.accepted) {
        if (args.trigger === 'auto') {
          const reason = `Deferred ${args.title} (${formatK(args.tokens)}${staleTag}): terminal did not accept input while unfocused.`
          await queuePending({
            sessionId: args.sessionId,
            terminalId: args.terminalId,
            workspaceId: args.workspaceId ?? null,
            agent: args.agent,
            title: args.title,
            model: args.model ?? null,
            tokens: args.tokens,
            queuedAt: Date.now(),
            reason,
            ...(args.staleCache ? { staleCache: true } : {})
          })
          return { sent: false, deferred: true, reason }
        }
        const reason = 'Terminal did not accept command (must be an active PTY in the focused workspace).'
        await recordError(reason)
        return { sent: false, reason }
      }

      const now = Date.now()
      await mutateState((state) => {
        const prev = state.bySession[args.sessionId]
        state.bySession[args.sessionId] = {
          lastCompactedAt: now,
          lastCompactedTokens: args.tokens,
          count: (prev?.count ?? 0) + 1,
          postCompactionMinTokens: null,
          hasDippedBelowThreshold: false,
          observedFloorTokens: prev?.observedFloorTokens ?? null
        }
        delete state.pending[args.sessionId]
        if (Object.keys(state.pending).length === 0) {
          state.lastError = null
        }
        const record: CompactionRecord = {
          at: now,
          sessionId: args.sessionId,
          terminalId: args.terminalId,
          agent: args.agent,
          title: args.title,
          model: args.model ?? null,
          tokens: args.tokens,
          tokensAfter: null,
          command,
          trigger: args.trigger,
          ...(args.staleCache ? { staleCache: true } : {})
        }
        state.history = [record, ...state.history].slice(0, MAX_HISTORY)
        state.totalCompactions += 1
        return { dirty: true, value: undefined }
      })

      const logStale = args.staleCache ? ', stale cache' : ''
      orca.log(
        `Sent ${command} to ${args.terminalId} (${args.agent}, ${args.tokens} context tokens, ${args.trigger}${logStale})`
      )
      if (args.trigger === 'auto' && args.settings.notifyOnCompact) {
        void orca.host
          .call('notifications.show', {
            title: 'Auto Compact',
            body: `Sent ${command} to ${args.agent} at ${formatK(args.tokens)} context tokens${staleTag}.`
          })
          .catch(() => {})
      }
      return { sent: true }
    } finally {
      inflight.delete(lockKey)
    }
  }

  async function flushPendingCompactions(): Promise<number> {
    const [settings, initialState] = await Promise.all([loadSettings(), readFreshState()])
    const entries = Object.values(initialState.pending)
    if (entries.length === 0) return 0

    const matching = entries.filter(
      (entry) =>
        (entry.workspaceId !== null && focusedWorkspaceId !== null && entry.workspaceId === focusedWorkspaceId) ||
        focusedTerminalIds.has(entry.terminalId)
    )
    if (matching.length === 0) return 0
    if (!settings.enabled) return 0

    const sessions = await listSessionsSafe(orca)
    const sessionById = new Map(sessions.map((s) => [s.sessionId, s]))
    const agents = await listAllAgentsSafe(orca, sessions, focusedWorkspaceId)
    const agentBySession = new Map<string, ListedAgent>()
    for (const a of agents) {
      if (a.sessionId) agentBySession.set(a.sessionId, a)
    }

    let flushed = 0
    let anyChanged = false

    for (const entry of matching) {
      const s = sessionById.get(entry.sessionId)
      if (!s || !s.running || !agentAllowed(s.agent, settings.agents)) {
        const removed = await mutateState((st) => {
          if (st.pending[entry.sessionId]) {
            delete st.pending[entry.sessionId]
            return { dirty: true, value: true }
          }
          return { dirty: false, value: false }
        })
        if (removed) anyChanged = true
        continue
      }
      const live = agentBySession.get(entry.sessionId)
      const terminalId = live?.terminalId ?? entry.terminalId
      if (live && !isIdle(live.state)) {
        // Agent started working again; keep pending until it goes idle or drops below threshold.
        continue
      }
      const reading = await activeContextReader(s.agent, s.sessionId, s.hostId)
      const contextTokens = reading?.contextTokens ?? null
      const model = reading?.model ?? entry.model
      const now = Date.now()
      const { cacheStale } = computeCacheTtlState(s.agent, reading, settings, now)

      const decision = await mutateState((st) => {
        let dirty = false
        const floorTokens = resolveObservedFloor(st.bySession[s.sessionId], reading?.baselineTokens)
        const thresholdInfo = resolveEffectiveThreshold(settings, model, floorTokens, cacheStale)

        if (
          observeSessionContext(st, {
            sessionId: s.sessionId,
            contextTokens,
            effectiveThreshold: thresholdInfo.effectiveThreshold,
            baseThreshold: thresholdInfo.baseThreshold,
            baselineTokens: reading?.baselineTokens,
            messageCount: s.messageCount,
            now
          })
        ) {
          dirty = true
        }

        const eligible = shouldCompact(contextTokens, st.bySession[s.sessionId], settings, now, {
          model,
          baselineTokens: reading?.baselineTokens,
          cacheExpired: cacheStale
        })
        if (!eligible && contextTokens !== null && contextTokens < thresholdInfo.effectiveThreshold) {
          if (st.pending[entry.sessionId]) {
            delete st.pending[entry.sessionId]
            dirty = true
          }
        }
        const staleCache =
          thresholdInfo.ttlLowered &&
          contextTokens !== null &&
          contextTokens < thresholdInfo.normalEffectiveThreshold
        return { dirty, value: { eligible, staleCache, changed: dirty } }
      })

      if (decision.changed) anyChanged = true
      if (!decision.eligible) continue

      const res = await triggerCompact({
        terminalId,
        sessionId: s.sessionId,
        workspaceId: s.workspaceId ?? entry.workspaceId,
        agent: s.agent,
        title: s.title || live?.title || entry.title,
        model,
        baselineTokens: reading?.baselineTokens,
        cacheExpired: cacheStale,
        staleCache: decision.staleCache,
        tokens: contextTokens ?? entry.tokens,
        trigger: 'auto',
        settings
      })
      if (res.sent) {
        flushed += 1
        anyChanged = true
      }
    }

    if (anyChanged) {
      await broadcast()
    }
    return flushed
  }

  async function scanIdleSessions(
    settings: AutoCompactSettings,
    options: { focusedOnly?: boolean; staleOnly?: boolean } = {}
  ): Promise<{ compacted: number; deferred: number }> {
    if (!settings.enabled) return { compacted: 0, deferred: 0 }
    if (options.focusedOnly && focusedWorkspaceId === null && focusedTerminalIds.size === 0) {
      return { compacted: 0, deferred: 0 }
    }

    const sessions = await listSessionsSafe(orca)
    const agents = await listAllAgentsSafe(orca, sessions, focusedWorkspaceId)
    const sessionById = new Map(sessions.map((s) => [s.sessionId, s]))
    let compacted = 0
    let deferred = 0

    for (const a of agents) {
      if (disposed) break
      if (!a.terminalId || !a.sessionId || !isIdle(a.state)) continue
      const s = sessionById.get(a.sessionId)
      if (!s || !s.running) continue
      if (!agentAllowed(s.agent, settings.agents)) continue

      const wsId = s.workspaceId ?? a.workspaceId ?? null
      const inFocused =
        focusedTerminalIds.has(a.terminalId) ||
        (wsId !== null && focusedWorkspaceId !== null && wsId === focusedWorkspaceId)
      if (options.focusedOnly && !inFocused) continue

      const reading = await activeContextReader(s.agent, s.sessionId, s.hostId)
      const contextTokens = reading?.contextTokens ?? null
      const model = reading?.model ?? null
      const now = Date.now()
      const { cacheStale } = computeCacheTtlState(s.agent, reading, settings, now)
      if (options.staleOnly && !cacheStale) continue

      const decision = await mutateState((st) => {
        const floorTokens = resolveObservedFloor(st.bySession[s.sessionId], reading?.baselineTokens)
        const thresholdInfo = resolveEffectiveThreshold(settings, model, floorTokens, cacheStale)
        const dirty = observeSessionContext(st, {
          sessionId: s.sessionId,
          contextTokens,
          effectiveThreshold: thresholdInfo.effectiveThreshold,
          baseThreshold: thresholdInfo.baseThreshold,
          baselineTokens: reading?.baselineTokens,
          messageCount: s.messageCount,
          now
        })
        if (options.staleOnly && hasFocusState && !inFocused && st.pending[s.sessionId]) {
          return { dirty, value: { eligible: false, staleCache: false } }
        }
        const ok = shouldCompact(contextTokens, st.bySession[s.sessionId], settings, now, {
          model,
          baselineTokens: reading?.baselineTokens,
          cacheExpired: cacheStale
        })
        const staleCache =
          thresholdInfo.ttlLowered &&
          contextTokens !== null &&
          contextTokens < thresholdInfo.normalEffectiveThreshold
        return { dirty, value: { eligible: ok, staleCache } }
      })

      if (!decision.eligible) continue

      const res = await triggerCompact({
        terminalId: a.terminalId,
        sessionId: s.sessionId,
        workspaceId: wsId,
        agent: s.agent,
        title: s.title || a.title || s.sessionId,
        model,
        baselineTokens: reading?.baselineTokens,
        cacheExpired: cacheStale,
        staleCache: decision.staleCache,
        tokens: contextTokens ?? 0,
        trigger: 'auto',
        settings
      })
      if (res.sent) compacted += 1
      if (res.deferred) deferred += 1
    }

    return { compacted, deferred }
  }

  async function checkFocusedWorkspaceSessions(): Promise<number> {
    const settings = await loadSettings()
    if (!settings.enabled || !settings.ttlAwareCompaction) return 0
    const { compacted } = await scanIdleSessions(settings, { focusedOnly: true, staleOnly: true })
    if (compacted > 0) {
      await broadcast()
    }
    return compacted
  }

  async function runTtlSweep(): Promise<void> {
    if (disposed || sweepRunning) return
    if (!cachedSettings.enabled || !cachedSettings.ttlAwareCompaction) return
    sweepRunning = true
    try {
      const settings = await loadSettings()
      if (disposed || !settings.enabled || !settings.ttlAwareCompaction) return
      const { compacted, deferred } = await scanIdleSessions(settings, { staleOnly: true })
      if (!disposed && (compacted > 0 || deferred > 0)) {
        await broadcast()
      }
    } catch (err) {
      orca.log(`TTL sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      sweepRunning = false
    }
  }

  async function checkIdleSessions(): Promise<{ compacted: number; pending: number; snapshot: Snapshot }> {
    const settings = await loadSettings()
    const { compacted } = await scanIdleSessions(settings)
    const snapshot = await broadcast()
    return { compacted, pending: snapshot.pendingCount, snapshot }
  }

  // React to CLI agents finishing a turn in a terminal pane.
  orca.events.on('agent.status.changed', async (payload) => {
    if (!payload.terminalId || !isIdle(payload.state)) return
    const settings = await loadSettings()
    if (!settings.enabled) return

    // Prefer workspaceListId (the canonical workspace ID used by agent.listSessions & workspace.changed),
    // and fall back to unscoped listSessionsSafe if sessionId wasn't found under the scoped workspace.
    const wsScope = payload.workspaceListId ?? payload.workspaceId ?? undefined
    const sessions = await listSessionsSafe(orca, wsScope)
    let matched: ListedSession | undefined
    if (payload.sessionId) {
      matched = sessions.find((s) => s.sessionId === payload.sessionId)
      if (!matched && wsScope) {
        const allSessions = await listSessionsSafe(orca)
        matched = allSessions.find((s) => s.sessionId === payload.sessionId)
      }
    } else {
      const running = sessions.filter((s) => s.running && s.agent.toLowerCase() !== 'antigravity')
      if (running.length === 1) matched = running[0]
    }
    if (!matched) return
    if (!agentAllowed(matched.agent, settings.agents)) return

    const reading = await activeContextReader(matched.agent, matched.sessionId, matched.hostId)
    const contextTokens = reading?.contextTokens ?? null
    const model = reading?.model ?? null
    const now = Date.now()
    const { cacheStale } = computeCacheTtlState(matched.agent, reading, settings, now)

    const decision = await mutateState((st) => {
      const floorTokens = resolveObservedFloor(st.bySession[matched.sessionId], reading?.baselineTokens)
      const thresholdInfo = resolveEffectiveThreshold(settings, model, floorTokens, cacheStale)
      const dirty = observeSessionContext(st, {
        sessionId: matched.sessionId,
        contextTokens,
        effectiveThreshold: thresholdInfo.effectiveThreshold,
        baseThreshold: thresholdInfo.baseThreshold,
        baselineTokens: reading?.baselineTokens,
        messageCount: matched.messageCount,
        now
      })
      const ok = shouldCompact(contextTokens, st.bySession[matched.sessionId], settings, now, {
        model,
        baselineTokens: reading?.baselineTokens,
        cacheExpired: cacheStale
      })
      const staleCache =
        thresholdInfo.ttlLowered &&
        contextTokens !== null &&
        contextTokens < thresholdInfo.normalEffectiveThreshold
      return { dirty, value: { eligible: ok, staleCache } }
    })

    if (!decision.eligible) return

    const res = await triggerCompact({
      terminalId: payload.terminalId,
      sessionId: matched.sessionId,
      workspaceId: matched.workspaceId ?? payload.workspaceListId ?? payload.workspaceId ?? null,
      agent: matched.agent,
      title: matched.title || payload.title || matched.sessionId,
      model,
      baselineTokens: reading?.baselineTokens,
      cacheExpired: cacheStale,
      staleCache: decision.staleCache,
      tokens: contextTokens ?? 0,
      trigger: 'auto',
      settings
    })
    if (res.sent || res.deferred) await broadcast()
  })

  // Track focused workspace/terminals, flush deferred compactions, and compact any idle sessions
  // in the newly focused workspace whose prompt cache expired while unfocused.
  orca.events.on('workspace.changed', async (payload) => {
    hasFocusState = true
    focusedWorkspaceId = payload.context?.workspaceId ?? null
    focusedTerminalIds = new Set((payload.context?.terminals ?? []).map((t) => t.id))
    await flushPendingCompactions()
    await checkFocusedWorkspaceSessions()
  })

  // Configure native mid-run auto-compaction on Claude Code (env) and Codex (-c flag) launches.
  orca.hooks.on('agent.launch.before', async (event, next) => {
    try {
      await settingsReady
    } catch {
      // Keep cached defaults if settings read failed.
    }
    if (!cachedSettings.enabled) return next(event)

    const agentKind = event.agent.toLowerCase()
    if (!agentAllowed(agentKind, cachedSettings.agents)) return next(event)

    const launchModel = extractLaunchModel(event.command)
    const modelForCliff = launchModel ?? (agentKind === 'codex' ? 'gpt-6' : null)
    const { effectiveThreshold } = resolveEffectiveThreshold(cachedSettings, modelForCliff)

    if (agentKind === 'claude' && cachedSettings.injectClaudeEnv) {
      if (event.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) return next(event)
      return next({
        ...event,
        env: {
          ...event.env,
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(effectiveThreshold)
        }
      })
    }

    if (agentKind === 'codex' && cachedSettings.injectCodexFlag) {
      const updatedCommand = injectCodexCompactFlag(event.command, effectiveThreshold)
      if (updatedCommand === event.command) return next(event)
      return next({
        ...event,
        command: updatedCommand
      })
    }

    return next(event)
  })

  // Commands
  orca.commands.register('auto-compact.toggle', async () => {
    const settings = await loadSettings()
    const nextEnabled = !settings.enabled
    cachedSettings = { ...settings, enabled: nextEnabled }
    await orca.settings.set('enabled', nextEnabled)
    await broadcast()
    return nextEnabled
      ? `Auto Compact enabled (${formatK(settings.thresholdTokens)} context tokens)`
      : 'Auto Compact paused'
  })

  orca.commands.register('auto-compact.checkNow', async () => {
    const { compacted, pending } = await checkIdleSessions()
    if (compacted > 0 && pending > 0) {
      return `Auto Compact compacted ${compacted} idle session(s); ${pending} waiting for workspace focus.`
    }
    if (compacted > 0) return `Auto Compact compacted ${compacted} idle session(s).`
    if (pending > 0) return `${pending} idle session(s) queued — focus their workspace to compact.`
    return 'No idle sessions over threshold.'
  })

  // Panel handlers
  orca.panels.handle('autoCompact.snapshot', async () => buildSnapshot())

  orca.panels.handle('autoCompact.setEnabled', async ({ enabled }) => {
    cachedSettings = { ...cachedSettings, enabled }
    await orca.settings.set('enabled', enabled)
    return broadcast()
  })

  orca.panels.handle('autoCompact.setThreshold', async ({ thresholdTokens }) => {
    const clamped = asInt(thresholdTokens, DEFAULTS.thresholdTokens, 20_000, 2_000_000)
    cachedSettings = { ...cachedSettings, thresholdTokens: clamped }
    await orca.settings.set('thresholdTokens', clamped)
    return broadcast()
  })

  orca.panels.handle('autoCompact.setRespectModelCliffs', async ({ respectModelCliffs }) => {
    cachedSettings = { ...cachedSettings, respectModelCliffs }
    await orca.settings.set('respectModelCliffs', respectModelCliffs)
    return broadcast()
  })

  orca.panels.handle('autoCompact.setTtlAware', async ({ ttlAwareCompaction }) => {
    cachedSettings = { ...cachedSettings, ttlAwareCompaction }
    await orca.settings.set('ttlAwareCompaction', ttlAwareCompaction)
    return broadcast()
  })

  orca.panels.handle('autoCompact.checkNow', async () => checkIdleSessions())

  orca.panels.handle('autoCompact.compactSession', async ({ terminalId, sessionId }) => {
    const settings = await loadSettings()
    const sessions = await listSessionsSafe(orca)
    const matched = sessionId ? sessions.find((s) => s.sessionId === sessionId) : undefined
    const reading = matched
      ? await activeContextReader(matched.agent, matched.sessionId, matched.hostId)
      : null
    const res = await triggerCompact({
      terminalId,
      sessionId: matched?.sessionId ?? sessionId ?? terminalId,
      workspaceId: matched?.workspaceId ?? null,
      agent: matched?.agent ?? 'cli',
      title: matched?.title ?? terminalId,
      model: reading?.model ?? null,
      baselineTokens: reading?.baselineTokens,
      tokens: reading?.contextTokens ?? 0,
      trigger: 'manual',
      settings
    })
    const snapshot = await broadcast()
    return { sent: res.sent, ...(res.reason ? { reason: res.reason } : {}), snapshot }
  })

  orca.panels.handle('autoCompact.clearHistory', async () => {
    await mutateState((state) => {
      state.history = []
      state.lastError = null
      return { dirty: true, value: undefined }
    })
    return broadcast()
  })

  orca.settings.onDidChange(() => {
    settingsReady = loadSettings().catch(() => cachedSettings)
    void settingsReady.then(() => broadcast())
  })

  const sweepTimer = setInterval(() => {
    void runTtlSweep()
  }, activeSweepIntervalMs)
  if (typeof (sweepTimer as { unref?: () => void }).unref === 'function') {
    ;(sweepTimer as { unref: () => void }).unref()
  }
  activeDeactivators.add(() => {
    disposed = true
    clearInterval(sweepTimer)
  })

  void (async () => {
    const [settings, state] = await Promise.all([settingsReady, readFreshState(), primeFocusContext()])
    await updateStatusBar(
      settings,
      state.totalCompactions,
      Object.keys(state.pending).length,
      state.totalTokensTrimmed
    )
  })()
}

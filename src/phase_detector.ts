// Phase-boundary detection, stuck-error-loop recovery, end-of-session amortization,
// adaptive prefix-relative threshold calculation, and conservative p99 Claude ingress
// guardrails for Auto Compact.
// Strictly erasable TypeScript (Node 22.18+/24 native type-stripping) with zero external deps.
import { statSync } from 'node:fs'

export const DEFAULT_MAX_EVENTS_PER_KEY = 24
export const DEFAULT_MAX_TRACKED_KEYS = 128
export const DEFAULT_WORKING_HEADROOM_TOKENS = 135_000
export const STATIC_PREFIX_BLOAT_TOKENS = 45_000
export const DEFAULT_INGRESS_MAX_BYTES = 250_000
export const DEFAULT_INGRESS_LINE_LIMIT = 400

export type SessionPhase =
  | 'PHASE_COMPLETE'
  | 'ACTIVE_DEBUG'
  | 'STUCK_ERROR_LOOP'
  | 'END_OF_SESSION_LIKELY'
  | 'NEUTRAL'

export type ToolCategory = 'edit' | 'read' | 'test' | 'commit' | 'bash' | 'other'

export interface ToolAfterPayload {
  agent: string
  workspaceId: string | null
  terminalId?: string
  tool: string
  input: unknown
  callId?: string
  output?: unknown
}

export interface RecordedToolEvent {
  at: number
  agent: string
  workspaceId: string | null
  terminalId: string | null
  tool: string
  category: ToolCategory
  filePath: string | null
  command: string | null
  failed: boolean
  errorSnippet: string | null
}

export interface ToolFailureInspection {
  failed: boolean
  errorSnippet: string | null
}

export interface ReadCallShareStats {
  totalCalls: number
  readCalls: number
  share: number
}

export interface PostCompactAmnesiaWindow {
  key: string
  terminalId: string | null
  workspaceId: string | null
  compactedAt: number
  targetTurns: number
  turnsElapsed: number
  preReadShare: number
  preTotalCalls: number
  preReadCalls: number
  postTotalCalls: number
  postReadCalls: number
  postReadShare: number
  /** Ratio of postReadShare / preReadShare when preReadShare > 0, else null. */
  amnesiaRatio: number | null
  complete: boolean
}

export interface ToolEventTrackerOptions {
  maxEventsPerKey?: number
  maxKeys?: number
}

export interface MarkCompactionOptions {
  terminalId?: string | null
  workspaceId?: string | null
  targetTurns?: number
  preWindowEvents?: number
  now?: number
}

export interface ClassifySessionPhaseOptions {
  agentState?: string
  mainAgentOutcome?: string | null
  recentUserTopicShift?: boolean
  totalTurns?: number
}

export interface PhaseTriggerInput {
  contextTokens: number
  effectiveThreshold: number
  hardCliffCap: number | null
  floorSafeMin: number | null
  phase: SessionPhase
  cacheStale: boolean
  phaseAwareTriggers: boolean
  debugGraceUsed: boolean
  now?: number
}

export type PhaseTriggerDecisionKind =
  | 'stale-cache'
  | 'classic-threshold'
  | 'below-soft-band'
  | 'phase-complete-soft-band'
  | 'error-loop-recovery'
  | 'wait-in-soft-band'
  | 'hard-cliff-ceiling'
  | 'debug-grace-deferral'
  | 'end-of-session-ttl-deferral'
  | 'hard-ceiling'

export interface PhaseTriggerResult {
  shouldTrigger: boolean
  decision: PhaseTriggerDecisionKind
  reason: PhaseTriggerDecisionKind
  softThreshold: number
  consumeDebugGrace?: boolean
}

export interface AdaptiveThresholdInput {
  observedPrefixTokens: number | null
  workingHeadroomTokens: number
  contextWindow?: number | null
  hardCliffCap: number | null
  fallbackThreshold: number
}

export interface AdaptiveThresholdResult {
  target: number
  adaptiveApplied: boolean
  effectiveHeadroom: number
}

export interface ClaudeIngressGuardrailEvent {
  agent: string
  tool: string
  input: unknown
}

export interface ClaudeIngressGuardrailResult {
  rewriteInput: Record<string, unknown>
  filePath: string
  fileSizeBytes: number
  appliedLimit: number
}

export type StatSizeFn = (filePath: string) => number | null

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g
const MAX_SNIPPET_CHARS = 180
const MAX_COMMAND_CHARS = 300
const MAX_EXTRACT_CHARS = 16_384

const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'multi_edit',
  'patch',
  'apply_patch',
  'notebookedit',
  'notebook_edit',
  'edit_file',
  'write_file',
  'create_file',
  'str_replace',
  'str_replace_editor',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file'
])

const READ_TOOLS = new Set([
  'read',
  'grep',
  'glob',
  'ls',
  'search',
  'view',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
  'ripgrep',
  'rg',
  'fd'
])

const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'run_command',
  'execute_command',
  'terminal',
  'exec',
  'exec_command',
  'cmd',
  'powershell',
  'pwsh',
  'sh',
  'zsh'
])

const ERROR_LOOP_CATEGORIES = new Set<ToolCategory>(['test', 'bash', 'edit'])

const FAILED_STATUS_VALUES = new Set(['error', 'failed', 'fail'])
const SUCCESS_STATUS_VALUES = new Set(['ok', 'success', 'succeeded', 'passed', 'pass'])

// Ordered from most informative diagnostic lines to generic exit-code banners.
const DIAGNOSTIC_ERROR_PATTERNS: readonly RegExp[] = [
  /\bAssertionError\b/,
  /Traceback \(most recent call last\)/,
  /\berror\s+TS\d+\b/,
  /\berror\[E\d+\]:/,
  /\bSyntaxError\b/,
  /(?:^|\n)\s*(?:TypeError|ReferenceError|RangeError|ModuleNotFoundError|ImportError|NameError|AttributeError|KeyError|ValueError):/,
  /(?:^|[\s:])(?:---\s*)?FAIL(?:\s+|:)/,
  /(?:^|\n)\s*FAILED\s+/,
  /(?:^|\n)\s*not ok\s+\d+\b/,
  /(?:^|\n)\s*#\s*fail\s+[1-9]\d*\b/i,
  /\b[1-9]\d*\s+failed\b/i,
  /(?:^|\n)\s*npm\s+(?:ERR!|error)\b/,
  /\bCommand failed\b/i,
  /(?:^|[\s([:])(?:exit\s+code|exit\s+status|exited\s+with\s+(?:code|status))(?:\s*[:=]\s*|\s+)[1-9]\d*\b/i
]

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

function normalizeSingleLine(text: string, maxChars: number): string {
  const cleaned = text.replace(ANSI_ESCAPE_RE, '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  if (cleaned.length <= maxChars) return cleaned
  const cutoff = Math.max(1, maxChars - 3)
  return `${cleaned.slice(0, cutoff).trimEnd()}...`
}

function parseOptionalInt(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.trunc(val)
  }
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed)) return Math.trunc(parsed)
    }
  }
  return null
}

function extractNestedText(val: unknown, depth = 0, budget = { remaining: MAX_EXTRACT_CHARS }): string {
  if (val == null || depth > 4 || budget.remaining <= 0) return ''
  if (typeof val === 'string') {
    const slice = val.length > budget.remaining ? val.slice(0, budget.remaining) : val
    budget.remaining -= slice.length
    return slice
  }
  if (Array.isArray(val)) {
    const parts: string[] = []
    for (const item of val) {
      if (budget.remaining <= 0) break
      const t = extractNestedText(item, depth + 1, budget)
      if (t) parts.push(t)
    }
    return parts.join('\n')
  }
  if (isPlainObject(val)) {
    const parts: string[] = []
    const priorityKeys = ['stderr', 'error', 'message', 'text', 'content', 'output', 'stdout', 'result', 'details']
    for (const key of priorityKeys) {
      if (budget.remaining <= 0) break
      if (key in val && val[key] != null) {
        const t = extractNestedText(val[key], depth + 1, budget)
        if (t) parts.push(t)
      }
    }
    return parts.join('\n')
  }
  return ''
}

function extractMatchingErrorSnippet(text: string): { matched: boolean; snippet: string | null } {
  const stripped = text.replace(ANSI_ESCAPE_RE, '')
  if (!stripped.trim()) return { matched: false, snippet: null }

  for (const pattern of DIAGNOSTIC_ERROR_PATTERNS) {
    const match = pattern.exec(stripped)
    if (!match) continue
    // Grab the line containing the match (plus next non-empty line if the matched line is just an exit code).
    const matchIdx = match.index
    const lineStart = stripped.lastIndexOf('\n', matchIdx) + 1
    const lineEndIdx = stripped.indexOf('\n', matchIdx)
    const lineEnd = lineEndIdx >= 0 ? lineEndIdx : stripped.length
    let snippetLine = stripped.slice(lineStart, lineEnd).trim()

    if (/^(?:exit\s+code|exit\s+status|exited\s+with|command failed)/i.test(snippetLine) && lineEnd < stripped.length) {
      const rest = stripped.slice(lineEnd + 1).split('\n')
      const nextLine = rest.find((l) => l.trim().length > 0)?.trim()
      if (nextLine) {
        snippetLine = `${snippetLine}: ${nextLine}`
      }
    }

    const normalized = normalizeSingleLine(snippetLine || match[0], MAX_SNIPPET_CHARS)
    return { matched: true, snippet: normalized || null }
  }

  return { matched: false, snippet: null }
}

export interface InspectToolFailureOptions {
  /**
   * When true (used for read-only tools like Read/Grep/Glob), only honor explicit
   * structured failure signals (`exitCode !== 0`, `isError`, `is_error`, `ok: false`,
   * `status: 'error'|'failed'`, or `error` field) and never regex-scan returned file
   * contents for error strings.
   */
  explicitOnly?: boolean
}

/**
 * Defensively inspects untyped `agent.tool.after` output (`JsonValue`) for tool failures
 * without false-positiving on passing test runner summaries (`0 failed`, `tests passed`).
 */
export function inspectToolFailure(
  output: unknown,
  options?: InspectToolFailureOptions
): ToolFailureInspection {
  const explicitOnly = options?.explicitOnly === true
  if (output == null || typeof output === 'boolean' || typeof output === 'number') {
    return { failed: false, errorSnippet: null }
  }

  if (typeof output === 'string') {
    if (explicitOnly) return { failed: false, errorSnippet: null }
    const res = extractMatchingErrorSnippet(output)
    return res.matched ? { failed: true, errorSnippet: res.snippet } : { failed: false, errorSnippet: null }
  }

  if (Array.isArray(output)) {
    for (const item of output) {
      if (isPlainObject(item)) {
        const itemInspection = inspectToolFailure(item, options)
        if (itemInspection.failed) return itemInspection
      }
    }
    if (explicitOnly) return { failed: false, errorSnippet: null }
    const text = extractNestedText(output)
    const res = extractMatchingErrorSnippet(text)
    return res.matched ? { failed: true, errorSnippet: res.snippet } : { failed: false, errorSnippet: null }
  }

  if (isPlainObject(output)) {
    const exitCode = parseOptionalInt(output.exitCode ?? output.exit_code)
    const explicitErrorFlag =
      output.isError === true ||
      output.is_error === true ||
      output.ok === false
    const statusRaw = typeof output.status === 'string' ? output.status.trim().toLowerCase() : ''
    const statusFailed = FAILED_STATUS_VALUES.has(statusRaw)
    const statusSucceeded = SUCCESS_STATUS_VALUES.has(statusRaw)
    const hasExplicitErrorProp =
      (typeof output.error === 'string' && output.error.trim().length > 0) ||
      isPlainObject(output.error)

    if (
      (exitCode !== null && exitCode !== 0) ||
      explicitErrorFlag ||
      statusFailed ||
      hasExplicitErrorProp
    ) {
      const nestedText = extractNestedText(output)
      const matched = extractMatchingErrorSnippet(nestedText)
      if (matched.snippet) {
        return { failed: true, errorSnippet: matched.snippet }
      }
      const fallbackText = normalizeSingleLine(nestedText, MAX_SNIPPET_CHARS)
      const fallback =
        fallbackText ||
        (exitCode !== null && exitCode !== 0 ? `Exit code ${exitCode}` : 'Tool execution failed')
      return { failed: true, errorSnippet: fallback }
    }

    if (explicitOnly) {
      return { failed: false, errorSnippet: null }
    }

    // Explicit zero exit code or success status with no error flags: trust structured success
    // so commands like `grep SyntaxError` do not false-positive on stdout matches.
    if (exitCode === 0 || (statusSucceeded && exitCode === null)) {
      return { failed: false, errorSnippet: null }
    }

    const nestedText = extractNestedText(output)
    const res = extractMatchingErrorSnippet(nestedText)
    return res.matched ? { failed: true, errorSnippet: res.snippet } : { failed: false, errorSnippet: null }
  }

  return { failed: false, errorSnippet: null }
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        current += ch + command[i + 1]
        i += 1
        continue
      }
      if (ch === '"') quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i += 1
      continue
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

function tokenizeSimpleWords(segment: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < segment.length) {
        i += 1
        current += segment[i]
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        words.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) words.push(current)
  return words
}

function basenameLower(token: string): string {
  const idx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'))
  const base = (idx >= 0 ? token.slice(idx + 1) : token).toLowerCase()
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/, '')
}

function classifyShellSegment(segment: string): 'commit' | 'test' | null {
  const tokens = tokenizeSimpleWords(segment)
  let idx = 0

  // Skip leading PowerShell `&`, env assignments, and common command wrappers.
  while (idx < tokens.length) {
    const raw = tokens[idx]
    const lower = basenameLower(raw)
    if (raw === '&' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      idx += 1
      continue
    }
    if (lower === 'env' || lower === 'sudo' || lower === 'time' || lower === 'nice') {
      idx += 1
      continue
    }
    if (lower === 'npx' || lower === 'pnpx' || lower === 'bunx') {
      idx += 1
      // Skip wrapper flags like `-y` / `--yes`
      while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1
      continue
    }
    if ((lower === 'uv' || lower === 'poetry' || lower === 'pipenv') && tokens[idx + 1]?.toLowerCase() === 'run') {
      idx += 2
      continue
    }
    if ((lower === 'python' || lower === 'python3' || lower === 'py') && tokens[idx + 1] === '-m') {
      idx += 2
      continue
    }
    break
  }

  if (idx >= tokens.length) return null
  const exec = basenameLower(tokens[idx])
  const rest = tokens.slice(idx + 1)
  const restLower = rest.map((t) => t.toLowerCase())

  // Commit / push / PR creation checks
  if (exec === 'git') {
    let subIdx = 0
    while (subIdx < restLower.length && restLower[subIdx].startsWith('-')) {
      const flag = restLower[subIdx]
      subIdx += flag === '-c' || flag === '-C' || flag === '--git-dir' || flag === '--work-tree' ? 2 : 1
    }
    const sub = restLower[subIdx]
    const isDryRun = restLower.includes('--dry-run') || (sub === 'push' && restLower.includes('-n'))
    if ((sub === 'commit' || sub === 'push') && !isDryRun) {
      return 'commit'
    }
  }
  if (exec === 'gh' && restLower[0] === 'pr' && restLower[1] === 'create') {
    return 'commit'
  }

  // Test / typecheck / lint runners
  if (exec === 'pytest' || exec === 'vitest' || exec === 'jest' || exec === 'tsc' || exec === 'eslint') {
    return 'test'
  }
  if (exec === 'cargo' && (restLower[0] === 'test' || restLower[0] === 'check')) {
    return 'test'
  }
  if (exec === 'go' && restLower[0] === 'test') {
    return 'test'
  }
  if (exec === 'npm' || exec === 'pnpm' || exec === 'yarn' || exec === 'bun') {
    const sub = restLower[0]
    const sub2 = restLower[1]
    if (sub === 'test' || sub === 't' || sub === 'vitest' || sub === 'jest' || sub === 'tsc' || sub === 'eslint') {
      return 'test'
    }
    if (sub === 'run' && (sub2 === 'test' || sub2 === 'typecheck' || sub2 === 'lint' || sub2?.startsWith('test:'))) {
      return 'test'
    }
  }
  if (exec === 'orca' && restLower[0] === 'plugin' && restLower[1] === 'test') {
    return 'test'
  }
  if (exec === 'make' && (restLower.includes('test') || restLower.includes('check'))) {
    return 'test'
  }
  if (exec === 'node') {
    if (restLower.includes('--test')) return 'test'
    const script = restLower.find((t) => !t.startsWith('-'))
    if (script && /(?:^|[/\\])(?:ci-)?test(?:\.[cm]?[jt]s)?$|\.test\.[cm]?[jt]s$/.test(script)) {
      return 'test'
    }
  }

  return null
}

function classifyShellCommand(command: string | null): 'commit' | 'test' | 'bash' {
  if (!command) return 'bash'
  const segments = splitShellSegments(command)
  let sawTest = false
  let sawCommit = false
  for (const seg of segments) {
    const kind = classifyShellSegment(seg)
    if (kind === 'commit') sawCommit = true
    else if (kind === 'test') sawTest = true
  }
  if (sawCommit) return 'commit'
  if (sawTest) return 'test'
  return 'bash'
}

function extractFilePathFromInput(input: unknown): string | null {
  if (!isPlainObject(input)) return null
  const keys = [
    'file_path',
    'filePath',
    'path',
    'target_file',
    'targetFile',
    'filename',
    'file',
    'notebook_path',
    'notebookPath'
  ]
  for (const k of keys) {
    const v = input[k]
    if (typeof v === 'string' && v.trim()) {
      return v.trim()
    }
  }
  const patchText = typeof input.patch === 'string' ? input.patch : typeof input.input === 'string' ? input.input : null
  if (patchText) {
    const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m.exec(patchText)
    if (m && m[1].trim()) return m[1].trim()
  }
  return null
}

function extractCommandFromInput(input: unknown): string | null {
  if (typeof input === 'string' && input.trim()) {
    return normalizeSingleLine(input, MAX_COMMAND_CHARS) || null
  }
  if (!isPlainObject(input)) return null
  for (const key of ['command', 'cmd', 'script']) {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) {
      return normalizeSingleLine(v, MAX_COMMAND_CHARS) || null
    }
  }
  return null
}

function categorizeTool(tool: string, command: string | null): ToolCategory {
  const lower = tool.trim().toLowerCase()
  if (!lower) return 'other'
  if (EDIT_TOOLS.has(lower)) return 'edit'
  if (READ_TOOLS.has(lower)) return 'read'
  if (SHELL_TOOLS.has(lower)) return classifyShellCommand(command)
  // Handle namespaced or tool-suffix variants cleanly (e.g. `mcp__fs__read_file`)
  const suffix = lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower
  if (EDIT_TOOLS.has(suffix)) return 'edit'
  if (READ_TOOLS.has(suffix)) return 'read'
  if (SHELL_TOOLS.has(suffix)) return classifyShellCommand(command)
  if (suffix === 'pytest' || suffix === 'vitest' || suffix === 'jest' || suffix.includes('run_test')) {
    return 'test'
  }
  return 'other'
}

export function classifyToolEvent(payload: ToolAfterPayload, now?: number): RecordedToolEvent {
  const at = typeof now === 'number' && Number.isFinite(now) ? Math.round(now) : Date.now()
  const agent = typeof payload.agent === 'string' ? payload.agent.trim().toLowerCase() : ''
  const workspaceId = typeof payload.workspaceId === 'string' && payload.workspaceId.trim() ? payload.workspaceId : null
  const terminalId =
    typeof payload.terminalId === 'string' && payload.terminalId.trim() ? payload.terminalId.trim() : null
  const tool = typeof payload.tool === 'string' ? payload.tool.trim() : ''
  const filePath = extractFilePathFromInput(payload.input)
  const command = extractCommandFromInput(payload.input)
  const category = categorizeTool(tool, command)
  const failure = inspectToolFailure(payload.output, { explicitOnly: category === 'read' })

  return {
    at,
    agent,
    workspaceId,
    terminalId,
    tool,
    category,
    filePath,
    command,
    failed: failure.failed,
    errorSnippet: failure.errorSnippet
  }
}

export function computeReadCallShare(
  events: readonly RecordedToolEvent[],
  windowSize?: number
): ReadCallShareStats {
  const slice =
    typeof windowSize === 'number' && Number.isFinite(windowSize) && windowSize > 0
      ? events.slice(-Math.round(windowSize))
      : events
  const totalCalls = slice.length
  let readCalls = 0
  for (const ev of slice) {
    if (ev.category === 'read') readCalls += 1
  }
  return {
    totalCalls,
    readCalls,
    share: totalCalls > 0 ? readCalls / totalCalls : 0
  }
}

/**
 * Bounded LRU ring-buffer tracker for observe-only `agent.tool.after` events,
 * keyed by `terminalId` with a `workspaceId` fallback index and post-compaction
 * 3-turn read-tool amnesia verification tracking.
 */
export class ToolEventTracker {
  private readonly maxEventsPerKey: number
  private readonly maxKeys: number
  private readonly byTerminal: Map<string, RecordedToolEvent[]>
  private readonly byWorkspace: Map<string, RecordedToolEvent[]>
  private readonly amnesiaWindows: Map<string, PostCompactAmnesiaWindow>

  constructor(options?: ToolEventTrackerOptions) {
    const maxEvents = options?.maxEventsPerKey
    const maxKeys = options?.maxKeys
    this.maxEventsPerKey =
      typeof maxEvents === 'number' && Number.isFinite(maxEvents) && maxEvents >= 1
        ? Math.round(maxEvents)
        : DEFAULT_MAX_EVENTS_PER_KEY
    this.maxKeys =
      typeof maxKeys === 'number' && Number.isFinite(maxKeys) && maxKeys >= 1
        ? Math.round(maxKeys)
        : DEFAULT_MAX_TRACKED_KEYS
    this.byTerminal = new Map<string, RecordedToolEvent[]>()
    this.byWorkspace = new Map<string, RecordedToolEvent[]>()
    this.amnesiaWindows = new Map<string, PostCompactAmnesiaWindow>()
  }

  private appendBounded(map: Map<string, RecordedToolEvent[]>, key: string, event: RecordedToolEvent): void {
    const existing = map.get(key)
    const list = existing ? existing : []
    // Refresh LRU order
    if (existing) map.delete(key)
    list.push(event)
    if (list.length > this.maxEventsPerKey) {
      list.splice(0, list.length - this.maxEventsPerKey)
    }
    map.set(key, list)
    while (map.size > this.maxKeys) {
      const oldestKey = map.keys().next().value
      if (oldestKey === undefined) break
      map.delete(oldestKey)
    }
  }

  private getLru(map: Map<string, RecordedToolEvent[]>, key: string): RecordedToolEvent[] | undefined {
    const existing = map.get(key)
    if (!existing) return undefined
    map.delete(key)
    map.set(key, existing)
    return existing
  }

  record(payload: ToolAfterPayload, now?: number): RecordedToolEvent {
    const event = classifyToolEvent(payload, now)
    if (event.terminalId) {
      this.appendBounded(this.byTerminal, event.terminalId, event)
    }
    if (event.workspaceId) {
      this.appendBounded(this.byWorkspace, event.workspaceId, event)
    }
    this.updateAmnesiaWindows(event)
    return event
  }

  getEvents(terminalId?: string | null, workspaceId?: string | null): readonly RecordedToolEvent[] {
    const termKey = typeof terminalId === 'string' && terminalId.trim() ? terminalId.trim() : null
    if (termKey) {
      const byTerm = this.getLru(this.byTerminal, termKey)
      if (byTerm) return byTerm.slice()
    }
    const wsKey = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null
    if (wsKey) {
      const byWs = this.getLru(this.byWorkspace, wsKey)
      if (byWs) {
        return byWs.filter(
          (ev) => ev.terminalId === null || (termKey !== null && ev.terminalId === termKey)
        )
      }
    }
    return []
  }

  clearTerminal(terminalId: string): void {
    const key = terminalId.trim()
    if (!key) return
    this.byTerminal.delete(key)
    this.amnesiaWindows.delete(key)
    for (const [winKey, win] of this.amnesiaWindows.entries()) {
      if (win.terminalId === key) {
        this.amnesiaWindows.delete(winKey)
      }
    }
  }

  clearWorkspace(workspaceId: string): void {
    const key = workspaceId.trim()
    if (!key) return
    this.byWorkspace.delete(key)
    this.amnesiaWindows.delete(key)
  }

  computeReadCallShare(events: readonly RecordedToolEvent[], windowSize?: number): ReadCallShareStats {
    return computeReadCallShare(events, windowSize)
  }

  /**
   * Starts a post-compaction amnesia verification window (default 3 subsequent turns)
   * capturing the pre-compaction read-call share baseline for comparison.
   */
  markCompaction(key: string, opts?: MarkCompactionOptions): PostCompactAmnesiaWindow {
    const normalizedKey = key.trim()
    const terminalId =
      typeof opts?.terminalId === 'string' && opts.terminalId.trim() ? opts.terminalId.trim() : null
    const workspaceId =
      typeof opts?.workspaceId === 'string' && opts.workspaceId.trim() ? opts.workspaceId.trim() : null
    const preEvents = this.getEvents(terminalId ?? normalizedKey, workspaceId)
    const preStats = computeReadCallShare(preEvents, opts?.preWindowEvents)
    const targetTurns =
      typeof opts?.targetTurns === 'number' && Number.isFinite(opts.targetTurns) && opts.targetTurns >= 1
        ? Math.round(opts.targetTurns)
        : 3
    const compactedAt =
      typeof opts?.now === 'number' && Number.isFinite(opts.now) ? Math.round(opts.now) : Date.now()

    const win: PostCompactAmnesiaWindow = {
      key: normalizedKey,
      terminalId: terminalId ?? (this.byTerminal.has(normalizedKey) ? normalizedKey : null),
      workspaceId,
      compactedAt,
      targetTurns,
      turnsElapsed: 0,
      preReadShare: preStats.share,
      preTotalCalls: preStats.totalCalls,
      preReadCalls: preStats.readCalls,
      postTotalCalls: 0,
      postReadCalls: 0,
      postReadShare: 0,
      amnesiaRatio: null,
      complete: false
    }

    this.amnesiaWindows.delete(normalizedKey)
    this.amnesiaWindows.set(normalizedKey, win)
    while (this.amnesiaWindows.size > this.maxKeys) {
      const oldestKey = this.amnesiaWindows.keys().next().value
      if (oldestKey === undefined) break
      this.amnesiaWindows.delete(oldestKey)
    }
    return { ...win }
  }

  /**
   * Advances the post-compaction turn counter for `key` (typically invoked on
   * turn-completion `agent.status.changed`) and finalizes the 3-turn amnesia ratio once reached.
   */
  recordTurnComplete(key: string): PostCompactAmnesiaWindow | null {
    const normalizedKey = key.trim()
    const win = this.amnesiaWindows.get(normalizedKey)
    if (!win) return null
    if (!win.complete) {
      win.turnsElapsed += 1
      if (win.turnsElapsed >= win.targetTurns) {
        win.complete = true
      }
      this.recomputeAmnesiaRatio(win)
    }
    return { ...win }
  }

  getAmnesiaWindow(key: string): PostCompactAmnesiaWindow | null {
    const win = this.amnesiaWindows.get(key.trim())
    return win ? { ...win } : null
  }

  size(): { terminals: number; workspaces: number; amnesiaWindows: number } {
    return {
      terminals: this.byTerminal.size,
      workspaces: this.byWorkspace.size,
      amnesiaWindows: this.amnesiaWindows.size
    }
  }

  private recomputeAmnesiaRatio(win: PostCompactAmnesiaWindow): void {
    win.postReadShare = win.postTotalCalls > 0 ? win.postReadCalls / win.postTotalCalls : 0
    win.amnesiaRatio = win.preReadShare > 0 ? win.postReadShare / win.preReadShare : null
  }

  private updateAmnesiaWindows(event: RecordedToolEvent): void {
    for (const win of this.amnesiaWindows.values()) {
      if (win.complete) continue
      const matchesTerminal =
        event.terminalId !== null && (win.terminalId === event.terminalId || win.key === event.terminalId)
      const matchesWorkspaceFallback =
        win.terminalId === null &&
        event.terminalId === null &&
        event.workspaceId !== null &&
        win.workspaceId === event.workspaceId
      if (!matchesTerminal && !matchesWorkspaceFallback) continue
      win.postTotalCalls += 1
      if (event.category === 'read') win.postReadCalls += 1
      this.recomputeAmnesiaRatio(win)
    }
  }
}

function normalizeFailureKey(ev: RecordedToolEvent): string | null {
  if (ev.command) return `cmd:${ev.command.toLowerCase()}`
  if (ev.filePath) return `file:${ev.filePath.toLowerCase()}`
  return null
}

function isStuckErrorLoop(events: readonly RecordedToolEvent[]): boolean {
  const recent = events.slice(-6)
  if (recent.length < 3) return false

  // If the latest non-read event is a passing test or successful commit, the loop is resolved.
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const ev = recent[i]
    if (ev.category === 'read' || ev.category === 'other') continue
    if (!ev.failed && (ev.category === 'test' || ev.category === 'commit')) {
      return false
    }
    break
  }

  // Case 1: >= 3 consecutive failing events (test/bash/edit) within the last 6 events
  // (ignoring pure read/other inspections interleaved between retries).
  let consecutiveFails = 0
  let maxConsecutiveFails = 0
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const ev = recent[i]
    if (ev.category === 'read' || ev.category === 'other') continue
    if (ev.failed && ERROR_LOOP_CATEGORIES.has(ev.category)) {
      consecutiveFails += 1
      if (consecutiveFails > maxConsecutiveFails) maxConsecutiveFails = consecutiveFails
    } else {
      break
    }
  }
  if (maxConsecutiveFails >= 3) return true

  // Case 2: >= 3 failing test/bash/edit events in the last 6 events with no subsequent
  // passing test/commit, repeating the same command or edited file (e.g. edit -> fail test x3).
  let lastResolutionIdx = -1
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    if (!recent[i].failed && (recent[i].category === 'test' || recent[i].category === 'commit')) {
      lastResolutionIdx = i
      break
    }
  }
  const afterResolution = recent.slice(lastResolutionIdx + 1)
  const failingEvents = afterResolution.filter((e) => e.failed && ERROR_LOOP_CATEGORIES.has(e.category))
  if (failingEvents.length >= 3) {
    const keyCounts = new Map<string, number>()
    for (const ev of failingEvents) {
      const k = normalizeFailureKey(ev)
      if (!k) continue
      const next = (keyCounts.get(k) ?? 0) + 1
      if (next >= 2) return true
      keyCounts.set(k, next)
    }
  }

  return false
}

function hasRecentCleanCommit(events: readonly RecordedToolEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev.category === 'edit') return false
    if (ev.failed && (ev.category === 'test' || ev.category === 'bash' || ev.category === 'commit')) {
      return false
    }
    if (ev.category === 'commit' && !ev.failed) return true
  }
  return false
}

function hasRecentCleanResolution(events: readonly RecordedToolEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev.category === 'edit') return false
    if (ev.failed && (ev.category === 'test' || ev.category === 'bash' || ev.category === 'commit')) {
      return false
    }
    if (!ev.failed && (ev.category === 'commit' || ev.category === 'test')) {
      return true
    }
  }
  return false
}

function isEndOfSessionLikely(
  events: readonly RecordedToolEvent[],
  opts?: ClassifySessionPhaseOptions
): boolean {
  if (events.length === 0) return false
  const agentState = opts?.agentState?.trim().toLowerCase()
  if (agentState !== 'done') return false
  const outcome = opts?.mainAgentOutcome?.trim().toLowerCase() ?? ''
  if (outcome && outcome !== 'success') return false

  // (a) Latest meaningful event is a successful commit with no later edits.
  if (hasRecentCleanCommit(events)) return true

  // (b) Zero edit events in the last 5 events (pure read-only Q&A / review completion),
  // provided the turn did not end on an unresolved failing test/command/commit.
  const last5 = events.slice(-5)
  const hasEdits = last5.some((e) => e.category === 'edit')
  const latest = last5[last5.length - 1]
  const endedOnFailure =
    latest.failed && (latest.category === 'test' || latest.category === 'bash' || latest.category === 'commit')
  if (!hasEdits && !endedOnFailure) return true

  return false
}

function isActiveDebug(events: readonly RecordedToolEvent[]): boolean {
  if (events.length === 0) return false
  const last4 = events.slice(-4)
  const last6 = events.slice(-6)

  // Find latest edit in the recent window and check whether any passing test/commit resolved it.
  let latestEditIdxIn6 = -1
  for (let i = last6.length - 1; i >= 0; i -= 1) {
    if (last6[i].category === 'edit') {
      latestEditIdxIn6 = i
      break
    }
  }
  if (latestEditIdxIn6 < 0) return false

  const afterEdit = last6.slice(latestEditIdxIn6 + 1)
  const resolvedAfterEdit = afterEdit.some(
    (e) => !e.failed && (e.category === 'test' || e.category === 'commit')
  )
  if (resolvedAfterEdit) return false

  // Active edit within the last 1-4 events with no passing test/commit yet.
  const editInLast4 = last4.some((e) => e.category === 'edit')
  if (editInLast4) return true

  // Edit just before last4 followed by 1-2 failing test/bash runs in last4.
  const failingAfterEdit = afterEdit.filter((e) => e.failed && (e.category === 'test' || e.category === 'bash'))
  return failingAfterEdit.length >= 1 && failingAfterEdit.length <= 2
}

function hasCommittedWithoutLaterEdits(events: readonly RecordedToolEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].category === 'edit') return false
    if (events[i].category === 'commit' && !events[i].failed) return true
  }
  return false
}

/**
 * Classifies live session trajectory into one of five compaction-timing phases:
 * `STUCK_ERROR_LOOP`, `END_OF_SESSION_LIKELY`, `PHASE_COMPLETE`, `ACTIVE_DEBUG`, or `NEUTRAL`.
 */
export function classifySessionPhase(
  events: readonly RecordedToolEvent[],
  opts?: ClassifySessionPhaseOptions
): SessionPhase {
  if (events.length === 0) return 'NEUTRAL'

  if (isStuckErrorLoop(events)) {
    return 'STUCK_ERROR_LOOP'
  }

  if (isEndOfSessionLikely(events, opts)) {
    return 'END_OF_SESSION_LIKELY'
  }

  if (hasRecentCleanResolution(events)) {
    return 'PHASE_COMPLETE'
  }

  if (opts?.recentUserTopicShift === true && hasCommittedWithoutLaterEdits(events)) {
    return 'PHASE_COMPLETE'
  }

  if (isActiveDebug(events)) {
    return 'ACTIVE_DEBUG'
  }

  return 'NEUTRAL'
}

/**
 * Evaluates the three-zone phase-aware compaction trigger policy (Zone A below soft band,
 * Zone B Soft Band [0.85x, 1.0x), Zone C Hard Ceiling >= 1.0x), strictly honoring hard
 * model pricing-cliff caps and stale-cache TTL overrides.
 */
export function evaluatePhaseTrigger(input: PhaseTriggerInput): PhaseTriggerResult {
  const effectiveThreshold = Math.max(1, Math.round(input.effectiveThreshold))
  const hardCliffCap =
    typeof input.hardCliffCap === 'number' && Number.isFinite(input.hardCliffCap) && input.hardCliffCap > 0
      ? Math.round(input.hardCliffCap)
      : null
  const floorSafeMin =
    typeof input.floorSafeMin === 'number' && Number.isFinite(input.floorSafeMin) && input.floorSafeMin > 0
      ? Math.round(input.floorSafeMin)
      : 0
  const softThreshold = Math.min(effectiveThreshold, Math.max(floorSafeMin, Math.round(effectiveThreshold * 0.85)))

  if (input.cacheStale) {
    const shouldTrigger =
      input.contextTokens >= effectiveThreshold || (hardCliffCap !== null && input.contextTokens >= hardCliffCap)
    return {
      shouldTrigger,
      decision: 'stale-cache',
      reason: 'stale-cache',
      softThreshold
    }
  }

  if (!input.phaseAwareTriggers) {
    const shouldTrigger =
      input.contextTokens >= effectiveThreshold || (hardCliffCap !== null && input.contextTokens >= hardCliffCap)
    return {
      shouldTrigger,
      decision: 'classic-threshold',
      reason: 'classic-threshold',
      softThreshold
    }
  }

  // Hard pricing-cliff ceiling is an absolute invariant — never defer past it.
  if (hardCliffCap !== null && input.contextTokens >= hardCliffCap) {
    return {
      shouldTrigger: true,
      decision: 'hard-cliff-ceiling',
      reason: 'hard-cliff-ceiling',
      softThreshold
    }
  }

  // Zone A: Below Soft Band
  if (input.contextTokens < softThreshold) {
    return {
      shouldTrigger: false,
      decision: 'below-soft-band',
      reason: 'below-soft-band',
      softThreshold
    }
  }

  // Zone B: Soft Band [softThreshold, effectiveThreshold)
  if (input.contextTokens < effectiveThreshold) {
    if (input.phase === 'PHASE_COMPLETE') {
      return {
        shouldTrigger: true,
        decision: 'phase-complete-soft-band',
        reason: 'phase-complete-soft-band',
        softThreshold
      }
    }
    if (input.phase === 'STUCK_ERROR_LOOP') {
      return {
        shouldTrigger: true,
        decision: 'error-loop-recovery',
        reason: 'error-loop-recovery',
        softThreshold
      }
    }
    return {
      shouldTrigger: false,
      decision: 'wait-in-soft-band',
      reason: 'wait-in-soft-band',
      softThreshold
    }
  }

  // Zone C: Hard Ceiling (contextTokens >= effectiveThreshold)
  const debugCeiling =
    hardCliffCap !== null ? Math.min(hardCliffCap, effectiveThreshold + 20_000) : effectiveThreshold + 20_000
  if (input.phase === 'ACTIVE_DEBUG' && !input.debugGraceUsed && input.contextTokens < debugCeiling) {
    return {
      shouldTrigger: false,
      decision: 'debug-grace-deferral',
      reason: 'debug-grace-deferral',
      consumeDebugGrace: true,
      softThreshold
    }
  }

  const endOfSessionCeiling =
    hardCliffCap !== null ? Math.min(hardCliffCap, effectiveThreshold + 40_000) : effectiveThreshold + 40_000
  if (input.phase === 'END_OF_SESSION_LIKELY' && input.contextTokens < endOfSessionCeiling) {
    return {
      shouldTrigger: false,
      decision: 'end-of-session-ttl-deferral',
      reason: 'end-of-session-ttl-deferral',
      softThreshold
    }
  }

  return {
    shouldTrigger: true,
    decision: 'hard-ceiling',
    reason: 'hard-ceiling',
    softThreshold
  }
}

/**
 * Computes the adaptive prefix-relative compaction threshold
 * `clamp(observedPrefix + effectiveHeadroom, minBound, 240_000)` capped by `hardCliffCap`,
 * with automatic headroom scaling for smaller context windows (`<= 128k`).
 */
export function computeAdaptiveThreshold(input: AdaptiveThresholdInput): AdaptiveThresholdResult {
  const hardCliffCap =
    typeof input.hardCliffCap === 'number' && Number.isFinite(input.hardCliffCap) && input.hardCliffCap > 0
      ? Math.round(input.hardCliffCap)
      : null
  const fallback = Math.round(input.fallbackThreshold)
  const baseHeadroom = Math.round(input.workingHeadroomTokens)

  if (
    typeof input.observedPrefixTokens !== 'number' ||
    !Number.isFinite(input.observedPrefixTokens) ||
    input.observedPrefixTokens <= 0
  ) {
    return {
      target: hardCliffCap !== null ? Math.min(fallback, hardCliffCap) : fallback,
      adaptiveApplied: false,
      effectiveHeadroom: baseHeadroom
    }
  }

  const contextWindow =
    typeof input.contextWindow === 'number' && Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? Math.round(input.contextWindow)
      : null
  const isSmallWindow = contextWindow !== null && contextWindow <= 128_000
  const effectiveHeadroom = isSmallWindow
    ? Math.min(baseHeadroom, Math.round(contextWindow * 0.55))
    : baseHeadroom

  const raw = Math.round(input.observedPrefixTokens) + effectiveHeadroom
  const minBound = isSmallWindow ? Math.min(150_000, Math.round(contextWindow * 0.75)) : 150_000
  const clamped = Math.max(minBound, Math.min(240_000, raw))
  const target = hardCliffCap !== null ? Math.min(clamped, hardCliffCap) : clamped

  return {
    target,
    adaptiveApplied: true,
    effectiveHeadroom
  }
}

/**
 * Flags sessions whose static system + MCP tool-schema prefix consumes a large share of
 * every turn (`>= 45k` tokens or `>= 30%` of the effective threshold).
 */
export function isStaticPrefixBloated(
  observedPrefixTokens: number | null | undefined,
  effectiveThreshold: number
): boolean {
  if (
    typeof observedPrefixTokens !== 'number' ||
    !Number.isFinite(observedPrefixTokens) ||
    observedPrefixTokens <= 0
  ) {
    return false
  }
  if (observedPrefixTokens >= STATIC_PREFIX_BLOAT_TOKENS) return true
  return (
    Number.isFinite(effectiveThreshold) &&
    effectiveThreshold > 0 &&
    observedPrefixTokens >= effectiveThreshold * 0.3
  )
}

/**
 * Conservative Tier-2 ingestion-gate guardrail for local Claude Code synchronous
 * `agent.tool.before` hooks: bounds unbounded `Read` calls on p99 giant files (> 250 KB)
 * to `defaultLineLimit` lines (400) while leaving normal files and non-Claude agents untouched.
 */
export function evaluateClaudeIngressGuardrail(
  event: ClaudeIngressGuardrailEvent,
  enabled: boolean,
  maxBytes = DEFAULT_INGRESS_MAX_BYTES,
  defaultLineLimit = DEFAULT_INGRESS_LINE_LIMIT,
  statSizeFn?: StatSizeFn
): ClaudeIngressGuardrailResult | null {
  if (enabled !== true) return null
  if (!event || typeof event.agent !== 'string' || event.agent.trim().toLowerCase() !== 'claude') {
    return null
  }
  if (typeof event.tool !== 'string') return null
  const toolName = event.tool.trim()
  if (toolName !== 'Read' && toolName !== 'read') return null
  if (!isPlainObject(event.input)) return null

  const rawPath =
    typeof event.input.file_path === 'string' && event.input.file_path.trim()
      ? event.input.file_path
      : typeof event.input.path === 'string' && event.input.path.trim()
        ? event.input.path
        : null
  if (!rawPath) return null

  // Respect any explicit `limit` already specified by the agent.
  if (event.input.limit != null) return null

  if (!Number.isFinite(maxBytes) || maxBytes < 0 || !Number.isFinite(defaultLineLimit) || defaultLineLimit <= 0) {
    return null
  }

  let fileSizeBytes: number | null = null
  try {
    if (statSizeFn) {
      fileSizeBytes = statSizeFn(rawPath)
    } else {
      const st = statSync(rawPath)
      if (!st.isFile()) return null
      fileSizeBytes = st.size
    }
  } catch {
    return null
  }

  if (typeof fileSizeBytes !== 'number' || !Number.isFinite(fileSizeBytes) || fileSizeBytes <= maxBytes) {
    return null
  }

  const appliedLimit = Math.round(defaultLineLimit)
  return {
    rewriteInput: { ...event.input, limit: appliedLimit },
    filePath: rawPath,
    fileSizeBytes: Math.round(fileSizeBytes),
    appliedLimit
  }
}

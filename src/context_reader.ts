// Reads exact latest-turn context window tokens, active model IDs, and turn timestamps
// from local (and Windows WSL) CLI agent transcripts across Orca harnesses.
// Never falls back to cumulative session totals.
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TAIL_BYTES = 512 * 1024
const pathCache = new Map<string, string | null>()
const wslHomesCache = new Map<string, string[]>()

export interface ContextReading {
  /** Exact latest-turn context tokens, or null if session metadata exists before any token-bearing turn. */
  contextTokens: number | null
  contextWindow?: number
  /** Static non-message baseline tokens (system prompt + tools) when reported by the harness. */
  baselineTokens?: number
  /** Best estimate of static system+tool prefix tokens when directly observable from the transcript/DB. */
  observedPrefixTokens?: number
  estimated?: boolean
  /** Active model identifier reported by the harness transcript or database. */
  model?: string
  /** Epoch milliseconds of the latest turn or update observed in the transcript/DB. */
  lastTurnAt?: number
  /** Prompt cache TTL in seconds detected from provider usage metadata (e.g. 3600 for Claude 1h, 300 for 5m). */
  cacheTtlSeconds?: number
  /** Resolved local or WSL file path to the session transcript JSONL/JSON file when available. */
  transcriptPath?: string
  source: string
}

export interface ParsedTurnReading {
  contextTokens: number
  contextWindow?: number
  baselineTokens?: number
  observedPrefixTokens?: number
  model?: string
  lastTurnAt?: number
  cacheTtlSeconds?: number
}

interface SqliteRow {
  [key: string]: unknown
}

function readTailWithMeta(filePath: string, maxBytes = TAIL_BYTES): { text: string; truncated: boolean } {
  const fd = openSync(filePath, 'r')
  try {
    const size = statSync(filePath).size
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    if (len <= 0) return { text: '', truncated: false }
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, start)
    const text = buf.toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      return { text: nl >= 0 ? text.slice(nl + 1) : '', truncated: true }
    }
    return { text, truncated: false }
  } finally {
    closeSync(fd)
  }
}

function readTail(filePath: string, maxBytes = TAIL_BYTES): string {
  return readTailWithMeta(filePath, maxBytes).text
}

function findEntryRecursive(
  root: string,
  match: (name: string, isDir: boolean) => boolean,
  maxDepth = 4
): string | null {
  let stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }]
  while (stack.length > 0) {
    const next: { dir: string; depth: number }[] = []
    for (const { dir, depth } of stack) {
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const isDir = entry.isDirectory()
        if (match(entry.name, isDir)) {
          return join(dir, entry.name)
        }
        if (isDir && depth < maxDepth && entry.name !== 'subagents') {
          next.push({ dir: join(dir, entry.name), depth: depth + 1 })
        }
      }
    }
    stack = next
  }
  return null
}

function cachedFind(
  cacheKey: string,
  roots: readonly string[],
  match: (name: string, isDir: boolean) => boolean,
  maxDepth = 4
): string | null {
  const cached = pathCache.get(cacheKey)
  if (cached) {
    try {
      statSync(cached)
      return cached
    } catch {
      pathCache.delete(cacheKey)
    }
  }
  for (const root of roots) {
    const found = findEntryRecursive(root, match, maxDepth)
    if (found) {
      pathCache.set(cacheKey, found)
      return found
    }
  }
  return null
}

function resolveHomes(hostId?: string, explicitHome?: string): string[] {
  if (explicitHome) return [explicitHome]
  const homes: string[] = [homedir()]
  if (process.platform === 'win32' && hostId && hostId.startsWith('wsl:')) {
    const distro = hostId.slice(4).trim()
    if (distro) {
      let wslHomes = wslHomesCache.get(distro)
      if (!wslHomes) {
        wslHomes = []
        const homeBase = `\\\\wsl.localhost\\${distro}\\home`
        try {
          for (const entry of readdirSync(homeBase, { withFileTypes: true })) {
            if (entry.isDirectory()) wslHomes.push(join(homeBase, entry.name))
          }
        } catch {
          // Distro stopped or unreachable.
        }
        wslHomes.push(`\\\\wsl.localhost\\${distro}\\root`)
        wslHomesCache.set(distro, wslHomes)
      }
      return [...wslHomes, ...homes]
    }
  }
  return homes
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

export function extractModelName(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '<synthetic>') return undefined
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        return extractModelName(parsed.id ?? parsed.model ?? parsed.modelID ?? parsed.name)
      } catch {
        // Not valid JSON; keep raw string.
      }
    }
    return trimmed
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    return extractModelName(obj.id ?? obj.model ?? obj.modelID ?? obj.name)
  }
  return undefined
}

export function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    const asNum = Number(trimmed)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e11 ? Math.round(asNum * 1000) : Math.round(asNum)
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

export function parseOmpOrPiReading(text: string): ParsedTurnReading | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line || (!line.includes('"contextSnapshot"') && !line.includes('"usage"'))) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const msg = obj.message as Record<string, unknown> | undefined
    if (!msg || msg.role !== 'assistant') continue
    const snap = msg.contextSnapshot as Record<string, unknown> | undefined
    const usage = msg.usage as Record<string, unknown> | undefined
    const provider = typeof msg.provider === 'string' ? msg.provider.trim().toLowerCase() : ''
    const isCursorProvider = provider === 'cursor' || provider.startsWith('cursor/')
    const model = extractModelName(msg.model)
    const lastTurnAt = parseTimestampMs(msg.timestamp) ?? parseTimestampMs(obj.timestamp)
    const nonMessage = snap && num(snap.nonMessageTokens) > 0 ? Math.round(num(snap.nonMessageTokens)) : undefined

    if (isCursorProvider) {
      // Cursor multi-call responses aggregate usage.totalTokens/output across internal sub-calls.
      // Only trust contextSnapshot.promptTokens and NEVER fall back to cumulative usage fields.
      if (snap && num(snap.promptTokens) > 0) {
        return {
          contextTokens: Math.round(num(snap.promptTokens)),
          ...(nonMessage ? { baselineTokens: nonMessage, observedPrefixTokens: nonMessage } : {}),
          ...(model ? { model } : {}),
          ...(lastTurnAt ? { lastTurnAt } : {})
        }
      }
      continue
    }

    if (snap && num(snap.promptTokens) > 0) {
      return {
        contextTokens: Math.round(num(snap.promptTokens) + num(usage?.output)),
        ...(nonMessage ? { baselineTokens: nonMessage, observedPrefixTokens: nonMessage } : {}),
        ...(model ? { model } : {}),
        ...(lastTurnAt ? { lastTurnAt } : {})
      }
    }
    if (usage) {
      const total = num(usage.totalTokens)
      if (total > 0) {
        return {
          contextTokens: Math.round(total),
          ...(nonMessage ? { baselineTokens: nonMessage, observedPrefixTokens: nonMessage } : {}),
          ...(model ? { model } : {}),
          ...(lastTurnAt ? { lastTurnAt } : {})
        }
      }
      const sum = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite) + num(usage.output)
      if (sum > 0) {
        return {
          contextTokens: Math.round(sum),
          ...(nonMessage ? { baselineTokens: nonMessage, observedPrefixTokens: nonMessage } : {}),
          ...(model ? { model } : {}),
          ...(lastTurnAt ? { lastTurnAt } : {})
        }
      }
    }
  }
  return null
}

export function parseOmpOrPiTail(text: string): number | null {
  return parseOmpOrPiReading(text)?.contextTokens ?? null
}

export function parseCodexTail(text: string): ParsedTurnReading | null {
  const lines = text.split('\n')
  let foundTokens: number | null = null
  let foundWindow: number | undefined
  let foundModel: string | undefined
  let foundTurnAt: number | undefined

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (
      !line ||
      (!line.includes('last_token_usage') &&
        !line.includes('token_usage_record') &&
        !line.includes('"turn_context"') &&
        !line.includes('"session_meta"'))
    ) {
      continue
    }
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const payload = obj.payload as Record<string, unknown> | undefined
    if (!payload) continue

    if (foundTokens === null && obj.type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info as Record<string, unknown> | undefined
      const last = info?.last_token_usage as Record<string, unknown> | undefined
      if (last) {
        const total = num(last.total_tokens) || num(last.input_tokens) + num(last.output_tokens)
        if (total > 0) {
          foundTokens = Math.round(total)
          const win = num(info?.model_context_window)
          if (win > 0) foundWindow = Math.round(win)
          foundTurnAt = parseTimestampMs(obj.timestamp) ?? parseTimestampMs(payload.timestamp)
          if (!foundModel) foundModel = extractModelName(payload.model ?? info?.model)
        }
      }
    } else if (foundTokens === null && obj.type === 'token_usage_record') {
      const usage = payload.usage as Record<string, unknown> | undefined
      if (usage) {
        const total = num(usage.total_tokens) || num(usage.input_tokens) + num(usage.output_tokens)
        if (total > 0) {
          foundTokens = Math.round(total)
          foundTurnAt = parseTimestampMs(obj.timestamp) ?? parseTimestampMs(payload.timestamp)
          if (!foundModel) foundModel = extractModelName(payload.model)
        }
      }
    } else if (!foundModel && (obj.type === 'turn_context' || obj.type === 'session_meta')) {
      foundModel = extractModelName(payload.model)
    }

    if (foundTokens !== null && foundModel) break
  }

  if (foundTokens === null) return null
  return {
    contextTokens: foundTokens,
    ...(foundWindow ? { contextWindow: foundWindow } : {}),
    ...(foundModel ? { model: foundModel } : {}),
    ...(foundTurnAt ? { lastTurnAt: foundTurnAt } : {})
  }
}

function extractClaudeCacheTtlSeconds(usage: Record<string, unknown>): number | undefined {
  const cc = usage.cache_creation
  if (cc && typeof cc === 'object' && !Array.isArray(cc)) {
    const obj = cc as Record<string, unknown>
    if (num(obj.ephemeral_1h_input_tokens) > 0) return 3600
    if (num(obj.ephemeral_5m_input_tokens) > 0) return 300
  }
  return undefined
}

export interface ParseClaudeOptions {
  /** Set true when text was sliced from a tail window (not byte 0) so early-turn heuristics are skipped. */
  isTruncatedTail?: boolean
  /** Optional total message count reported by the host (early-turn prefix detection applies when <= 2). */
  messageCount?: number
}

function isClaudeCompactBoundary(obj: Record<string, unknown>): boolean {
  const type = typeof obj.type === 'string' ? obj.type : ''
  const subtype = typeof obj.subtype === 'string' ? obj.subtype : ''
  if (type === 'compact_boundary' || type === 'microcompact_boundary') return true
  if (type === 'system' && (subtype === 'compact_boundary' || subtype === 'microcompact_boundary')) {
    return true
  }
  return false
}

function looksLikeClaudeUserEntry(line: string): boolean {
  if (line.length <= 2048) {
    return /"type"\s*:\s*"user"/.test(line)
  }
  return /"type"\s*:\s*"user"/.test(line.slice(0, 1024)) || /"type"\s*:\s*"user"/.test(line.slice(-512))
}

export function parseClaudeReading(text: string, options?: ParseClaudeOptions): ParsedTurnReading | null {
  const lines = text.split('\n')
  let latestTotal: number | null = null
  let latestModel: string | undefined
  let latestTurnAt: number | undefined
  let latestCacheTtl: number | undefined

  let firstTurnCacheRead = 0
  let firstTurnPromptTokens = 0
  let firstTurnTotal = 0
  let assistantCount = 0
  let userCount = 0
  let awaitingPostCompactTurn = false
  let postCompactPrefix: number | undefined

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line) continue

    const hasUsage = line.includes('"usage"')
    const hasBoundary = line.includes('compact_boundary')

    if (!hasUsage && !hasBoundary) {
      if (userCount <= 3 && looksLikeClaudeUserEntry(line)) {
        userCount += 1
      }
      continue
    }

    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }

    if (isClaudeCompactBoundary(obj)) {
      awaitingPostCompactTurn = true
      continue
    }

    if (obj.type === 'user') {
      userCount += 1
      continue
    }

    if (obj.type !== 'assistant') continue
    const msg = obj.message as Record<string, unknown> | undefined
    if (!msg || msg.model === '<synthetic>') continue
    const usage = msg.usage as Record<string, unknown> | undefined
    if (!usage) continue

    const inputTokens = num(usage.input_tokens)
    const cacheCreation = num(usage.cache_creation_input_tokens)
    const cacheRead = num(usage.cache_read_input_tokens)
    const outputTokens = num(usage.output_tokens)
    const promptTokens = Math.round(inputTokens + cacheCreation + cacheRead)
    const total = Math.round(inputTokens + cacheCreation + cacheRead + outputTokens)
    if (total <= 0) continue

    assistantCount += 1
    if (assistantCount === 1) {
      firstTurnCacheRead = Math.round(cacheRead)
      firstTurnPromptTokens = promptTokens
      firstTurnTotal = total
    }

    if (awaitingPostCompactTurn) {
      const candidate = cacheRead > 0 ? Math.round(cacheRead) : promptTokens > 0 ? promptTokens : total
      if (candidate > 0) {
        postCompactPrefix = candidate
      }
      awaitingPostCompactTurn = false
    }

    latestTotal = total
    latestModel = extractModelName(msg.model)
    latestTurnAt = parseTimestampMs(obj.timestamp) ?? parseTimestampMs(msg.timestamp)
    const ttl = extractClaudeCacheTtlSeconds(usage)
    if (ttl !== undefined) {
      latestCacheTtl = ttl
    }
  }

  if (latestTotal === null) return null

  let observedPrefixTokens: number | undefined
  const isEarlyTurn =
    !options?.isTruncatedTail &&
    (options?.messageCount !== undefined
      ? options.messageCount >= 0 && options.messageCount <= 2
      : assistantCount <= 2 && userCount <= 2)
  if (postCompactPrefix !== undefined && postCompactPrefix > 0) {
    observedPrefixTokens = postCompactPrefix
  } else if (isEarlyTurn) {
    const earlyCandidate =
      firstTurnCacheRead > 0
        ? firstTurnCacheRead
        : firstTurnPromptTokens > 0
          ? firstTurnPromptTokens
          : firstTurnTotal
    if (earlyCandidate > 0) {
      observedPrefixTokens = earlyCandidate
    }
  }

  return {
    contextTokens: latestTotal,
    ...(observedPrefixTokens !== undefined ? { observedPrefixTokens } : {}),
    ...(latestModel ? { model: latestModel } : {}),
    ...(latestTurnAt ? { lastTurnAt: latestTurnAt } : {}),
    ...(latestCacheTtl !== undefined ? { cacheTtlSeconds: latestCacheTtl } : {})
  }
}

export function parseClaudeTail(text: string): number | null {
  return parseClaudeReading(text)?.contextTokens ?? null
}

export function parseOpenCodeMessage(dataJson: string): {
  contextTokens: number | null
  model?: string
  lastTurnAt?: number
} | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(dataJson)
  } catch {
    return null
  }
  const model = extractModelName(obj.model) ?? extractModelName(obj.modelID)
  const time = obj.time as Record<string, unknown> | undefined
  const lastTurnAt =
    parseTimestampMs(time?.completed) ?? parseTimestampMs(time?.created) ?? parseTimestampMs(obj.timestamp)
  const tokens = obj.tokens as Record<string, unknown> | undefined
  let contextTokens: number | null = null
  if (tokens) {
    const total = num(tokens.total)
    if (total > 0) {
      contextTokens = Math.round(total)
    } else {
      const cache = tokens.cache as Record<string, unknown> | undefined
      const sum =
        num(tokens.input) +
        num(tokens.output) +
        num(tokens.reasoning) +
        num(cache?.read) +
        num(cache?.write)
      if (sum > 0) contextTokens = Math.round(sum)
    }
  }
  if (contextTokens === null && !model && !lastTurnAt) return null
  return {
    contextTokens,
    ...(model ? { model } : {}),
    ...(lastTurnAt ? { lastTurnAt } : {})
  }
}

export function parseOpenCodeTokens(dataJson: string): number | null {
  return parseOpenCodeMessage(dataJson)?.contextTokens ?? null
}

export function parseGrokSignals(text: string): ParsedTurnReading | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(text)
  } catch {
    return null
  }
  const used = num(obj.contextTokensUsed)
  if (used <= 0) return null
  const win = num(obj.contextWindowTokens)
  const modelsUsed = Array.isArray(obj.modelsUsed) ? obj.modelsUsed : []
  const model =
    extractModelName(obj.primaryModelId) ??
    (modelsUsed.length > 0 ? extractModelName(modelsUsed[modelsUsed.length - 1]) : undefined)
  const lastTurnAt = parseTimestampMs(obj.updatedAt ?? obj.lastTurnAt ?? obj.timestamp)
  return {
    contextTokens: Math.round(used),
    ...(win > 0 ? { contextWindow: Math.round(win) } : {}),
    ...(model ? { model } : {}),
    ...(lastTurnAt ? { lastTurnAt } : {})
  }
}

export function parseGenericUsageReading(text: string): ParsedTurnReading | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line || (!line.includes('usage') && !line.includes('tokens') && !line.includes('Token'))) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const msg = obj.message as Record<string, unknown> | undefined
    const payload = obj.payload as Record<string, unknown> | undefined
    const model =
      extractModelName(msg?.model) ?? extractModelName(payload?.model) ?? extractModelName(obj.model)
    const lastTurnAt =
      parseTimestampMs(msg?.timestamp ?? msg?.createdAt) ??
      parseTimestampMs(obj.timestamp ?? obj.createdAt ?? obj.updatedAt) ??
      parseTimestampMs(payload?.timestamp)
    const candidates = [obj.usage, obj.usageMetadata, msg?.usage, payload?.usage]
    for (const c of candidates) {
      if (!c || typeof c !== 'object') continue
      const u = c as Record<string, unknown>
      const direct =
        num(u.totalTokenCount) ||
        num(u.total_tokens) ||
        num(u.totalTokens) ||
        num(u.promptTokenCount) + num(u.candidatesTokenCount)
      if (direct > 0) {
        return {
          contextTokens: Math.round(direct),
          ...(model ? { model } : {}),
          ...(lastTurnAt ? { lastTurnAt } : {})
        }
      }
      const sum =
        num(u.input_tokens) +
        num(u.cache_creation_input_tokens) +
        num(u.cache_read_input_tokens) +
        num(u.output_tokens) +
        num(u.input) +
        num(u.cacheRead) +
        num(u.cacheWrite) +
        num(u.output)
      if (sum > 0) {
        return {
          contextTokens: Math.round(sum),
          ...(model ? { model } : {}),
          ...(lastTurnAt ? { lastTurnAt } : {})
        }
      }
    }
  }
  return null
}

export function parseGenericUsageTail(text: string): number | null {
  return parseGenericUsageReading(text)?.contextTokens ?? null
}

export function parseGeminiReading(text: string): ParsedTurnReading | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(text)
  } catch {
    return null
  }
  const messages = Array.isArray(obj.messages) ? obj.messages : []
  const topModel = extractModelName(obj.model)
  const topTurnAt = parseTimestampMs(obj.lastUpdated ?? obj.updatedAt ?? obj.timestamp)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i] as Record<string, unknown> | undefined
    if (!m) continue
    const model = extractModelName(m.model) ?? topModel
    const lastTurnAt = parseTimestampMs(m.timestamp ?? m.createdAt) ?? topTurnAt
    const t = m.tokens as Record<string, unknown> | undefined
    if (t) {
      const val = num(t.total) || num(t.input) + num(t.output) + num(t.cached) + num(t.thoughts)
      if (val > 0) {
        return {
          contextTokens: Math.round(val),
          ...(model ? { model } : {}),
          ...(lastTurnAt ? { lastTurnAt } : {})
        }
      }
    }
    const u = m.usageMetadata as Record<string, unknown> | undefined
    if (u) {
      const val = num(u.totalTokenCount) || num(u.promptTokenCount) + num(u.candidatesTokenCount)
      if (val > 0) {
        return {
          contextTokens: Math.round(val),
          ...(model ? { model } : {}),
          ...(lastTurnAt ? { lastTurnAt } : {})
        }
      }
    }
  }
  return null
}

export function parseGeminiSessionJson(text: string): number | null {
  return parseGeminiReading(text)?.contextTokens ?? null
}

interface SqliteDbHandle {
  all(sql: string, ...params: unknown[]): SqliteRow[]
  get(sql: string, ...params: unknown[]): SqliteRow | undefined
  close(): void
}

const PY_SQLITE_SCRIPT = [
  'import json, sqlite3, sys',
  'from pathlib import Path',
  'db_path, sql, params_json = sys.argv[1], sys.argv[2], sys.argv[3]',
  'try:',
  '    uri = Path(db_path).resolve().as_uri() + "?mode=ro"',
  '    con = sqlite3.connect(uri, uri=True, timeout=1.0)',
  '    con.row_factory = sqlite3.Row',
  '    try:',
  '        rows = [dict(r) for r in con.execute(sql, json.loads(params_json)).fetchall()]',
  '        sys.stdout.write(json.dumps({"ok": True, "rows": rows}))',
  '    finally:',
  '        con.close()',
  'except Exception as e:',
  '    sys.stdout.write(json.dumps({"ok": False, "error": str(e)}))'
].join('\n')

let cachedPythonBin: string | null | undefined

export function querySqliteViaPython(dbPath: string, sql: string, params: unknown[]): SqliteRow[] | null {
  const candidates =
    cachedPythonBin !== undefined
      ? cachedPythonBin
        ? [cachedPythonBin]
        : []
      : process.platform === 'win32'
        ? ['python', 'python3']
        : ['python3', 'python']

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['-c', PY_SQLITE_SCRIPT, dbPath, sql, JSON.stringify(params)], {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
      const parsed = JSON.parse(out) as { ok?: boolean; rows?: SqliteRow[] }
      if (parsed && typeof parsed.ok === 'boolean') {
        cachedPythonBin = bin
        return parsed.ok && Array.isArray(parsed.rows) ? parsed.rows : null
      }
    } catch {
      // Missing binary or non-functional Windows Store stub; try next candidate without caching.
      continue
    }
  }
  if (cachedPythonBin === undefined) cachedPythonBin = null
  return null
}

function makePythonFallbackHandle(dbPath: string): SqliteDbHandle {
  return {
    all(sql: string, ...params: unknown[]): SqliteRow[] {
      const rows = querySqliteViaPython(dbPath, sql, params)
      if (rows === null) throw new Error('SQLite fallback query failed')
      return rows
    },
    get(sql: string, ...params: unknown[]): SqliteRow | undefined {
      const rows = querySqliteViaPython(dbPath, sql, params)
      if (rows === null) throw new Error('SQLite fallback query failed')
      return rows[0]
    },
    close(): void {
      // No persistent handle held.
    }
  }
}

async function openSqliteReadOnly(dbPath: string): Promise<SqliteDbHandle | null> {
  try {
    statSync(dbPath)
  } catch {
    return null
  }
  try {
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (
        path: string,
        opts?: { readOnly?: boolean; timeout?: number }
      ) => {
        prepare(sql: string): {
          all(...params: unknown[]): SqliteRow[]
          get(...params: unknown[]): SqliteRow | undefined
        }
        exec?(sql: string): void
        close(): void
      }
    }
    let db: InstanceType<typeof sqlite.DatabaseSync>
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
    } catch {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
      try {
        db.exec?.('PRAGMA busy_timeout = 1000')
      } catch {
        // Ignore pragma failures on strict read-only handles.
      }
    }
    return {
      all(sql: string, ...params: unknown[]): SqliteRow[] {
        return db.prepare(sql).all(...params)
      },
      get(sql: string, ...params: unknown[]): SqliteRow | undefined {
        return db.prepare(sql).get(...params)
      },
      close(): void {
        db.close()
      }
    }
  } catch {
    // Fallback when node:sqlite is unavailable or cannot open WAL-mode read-only DBs.
    return makePythonFallbackHandle(dbPath)
  }
}

async function readOpenCodeContext(
  sessionId: string,
  homes: readonly string[],
  source: string,
  explicitHome?: string
): Promise<ContextReading | null> {
  const dbPaths: string[] = []
  if (!explicitHome && process.env.XDG_DATA_HOME) {
    dbPaths.push(join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db'))
  }
  for (const home of homes) {
    dbPaths.push(join(home, '.local', 'share', 'opencode', 'opencode.db'))
  }

  const seen = new Set<string>()
  for (const dbPath of dbPaths) {
    if (seen.has(dbPath)) continue
    seen.add(dbPath)
    const db = await openSqliteReadOnly(dbPath)
    if (!db) continue
    try {
      let bestModel: string | undefined
      let bestTurnAt: number | undefined

      try {
        const rows = db.all(
          "SELECT data, time_updated, time_created FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC, time_created DESC LIMIT 15",
          sessionId
        )
        for (const r of rows) {
          const rowTs = parseTimestampMs(r.time_updated) ?? parseTimestampMs(r.time_created)
          if (typeof r.data === 'string') {
            const parsed = parseOpenCodeMessage(r.data)
            if (parsed) {
              if (!bestModel && parsed.model) bestModel = parsed.model
              if (!bestTurnAt && (parsed.lastTurnAt ?? rowTs)) bestTurnAt = parsed.lastTurnAt ?? rowTs
              if (parsed.contextTokens !== null) {
                return {
                  contextTokens: parsed.contextTokens,
                  ...(parsed.model ?? bestModel ? { model: parsed.model ?? bestModel } : {}),
                  ...(parsed.lastTurnAt ?? rowTs ?? bestTurnAt
                    ? { lastTurnAt: parsed.lastTurnAt ?? rowTs ?? bestTurnAt }
                    : {}),
                  source
                }
              }
            }
          }
        }
      } catch {
        // v1 database without session_message
      }

      try {
        const rows = db.all(
          'SELECT data, time_updated, time_created FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 15',
          sessionId
        )
        for (const r of rows) {
          const rowTs = parseTimestampMs(r.time_updated) ?? parseTimestampMs(r.time_created)
          if (typeof r.data === 'string') {
            const parsed = parseOpenCodeMessage(r.data)
            if (parsed) {
              if (!bestModel && parsed.model) bestModel = parsed.model
              if (!bestTurnAt && (parsed.lastTurnAt ?? rowTs)) bestTurnAt = parsed.lastTurnAt ?? rowTs
              if (parsed.contextTokens !== null) {
                return {
                  contextTokens: parsed.contextTokens,
                  ...(parsed.model ?? bestModel ? { model: parsed.model ?? bestModel } : {}),
                  ...(parsed.lastTurnAt ?? rowTs ?? bestTurnAt
                    ? { lastTurnAt: parsed.lastTurnAt ?? rowTs ?? bestTurnAt }
                    : {}),
                  source
                }
              }
            }
          }
        }
      } catch {
        // Ignore missing v1 table
      }

      // If the session exists (e.g., started or hit a turn-1 error before producing tokens),
      // return its active model and timestamp metadata while keeping contextTokens null.
      for (const table of ['session_v2', 'session']) {
        try {
          const meta = db.get(`SELECT model, time_updated, time_created FROM ${table} WHERE id = ? LIMIT 1`, sessionId)
          if (meta) {
            const metaModel = extractModelName(meta.model) ?? bestModel
            const metaTs =
              bestTurnAt ?? parseTimestampMs(meta.time_updated) ?? parseTimestampMs(meta.time_created)
            if (metaModel || metaTs) {
              return {
                contextTokens: null,
                ...(metaModel ? { model: metaModel } : {}),
                ...(metaTs ? { lastTurnAt: metaTs } : {}),
                source
              }
            }
          }
        } catch {
          // Ignore missing table
        }
      }

      if (bestModel || bestTurnAt) {
        return {
          contextTokens: null,
          ...(bestModel ? { model: bestModel } : {}),
          ...(bestTurnAt ? { lastTurnAt: bestTurnAt } : {}),
          source
        }
      }
    } finally {
      db.close()
    }
  }
  return null
}

async function readHermesContext(
  sessionId: string,
  homes: readonly string[],
  hostId?: string,
  explicitHome?: string
): Promise<ContextReading | null> {
  const dbCandidates: string[] = []
  const sessionRoots: string[] = []
  if (!explicitHome && process.platform === 'win32' && process.env.LOCALAPPDATA) {
    dbCandidates.push(join(process.env.LOCALAPPDATA, 'hermes', 'state.db'))
    sessionRoots.push(join(process.env.LOCALAPPDATA, 'hermes', 'sessions'))
  }
  for (const home of homes) {
    dbCandidates.push(join(home, '.hermes', 'state.db'))
    sessionRoots.push(join(home, '.hermes', 'sessions'))
  }

  const transcriptPath = cachedFind(
    `hermes-transcript:${hostId ?? 'local'}:${sessionId}`,
    sessionRoots,
    (name, isDir) =>
      !isDir &&
      (name === `${sessionId}.json` ||
        name === `${sessionId}.jsonl` ||
        name.endsWith(`_${sessionId}.json`) ||
        name.endsWith(`_${sessionId}.jsonl`) ||
        name.endsWith(`-${sessionId}.json`) ||
        name.endsWith(`-${sessionId}.jsonl`)),
    2
  )

  for (const dbPath of dbCandidates) {
    const db = await openSqliteReadOnly(dbPath)
    if (!db) continue
    try {
      let model: string | undefined
      let lastTurnAt: number | undefined
      let sysChars = 0
      try {
        const sessRow = db.get(
          "SELECT model, last_activity_at, started_at, LENGTH(COALESCE(system_prompt, '')) AS sc FROM sessions WHERE id = ?",
          sessionId
        )
        if (sessRow) {
          model = extractModelName(sessRow.model)
          lastTurnAt = parseTimestampMs(sessRow.last_activity_at) ?? parseTimestampMs(sessRow.started_at)
          sysChars = num(sessRow.sc)
        }
      } catch {
        // Older Hermes schema without last_activity_at/model columns.
        try {
          const sysRow = db.get("SELECT LENGTH(COALESCE(system_prompt, '')) AS sc FROM sessions WHERE id = ?", sessionId)
          sysChars = num(sysRow?.sc)
        } catch {
          // Ignore
        }
      }

      const sysBaseline = sysChars > 0 ? Math.round(sysChars / 4) : 0
      const baselineFields =
        sysBaseline > 0 ? { baselineTokens: sysBaseline, observedPrefixTokens: sysBaseline } : {}
      const transcriptFields = transcriptPath ? { transcriptPath } : {}

      const exactRow = db.get(
        'SELECT SUM(token_count) AS tok, MAX(timestamp) AS ts FROM messages WHERE session_id = ? AND (compacted IS NULL OR compacted = 0) AND token_count IS NOT NULL',
        sessionId
      )
      if (exactRow && num(exactRow.tok) > 0) {
        const msgTs = parseTimestampMs(exactRow.ts) ?? lastTurnAt
        return {
          contextTokens: Math.round(num(exactRow.tok)),
          ...baselineFields,
          ...(model ? { model } : {}),
          ...(msgTs ? { lastTurnAt: msgTs } : {}),
          ...transcriptFields,
          source: 'hermes'
        }
      }
      const charRow = db.get(
        "SELECT SUM(LENGTH(COALESCE(api_content, content, '')) + LENGTH(COALESCE(tool_calls, '')) + LENGTH(COALESCE(reasoning, ''))) AS chars, MAX(timestamp) AS ts FROM messages WHERE session_id = ? AND (compacted IS NULL OR compacted = 0)",
        sessionId
      )
      const chars = num(charRow?.chars)
      if (chars > 0) {
        const est = Math.round((chars + sysChars) / 4)
        const msgTs = parseTimestampMs(charRow?.ts) ?? lastTurnAt
        if (est > 0) {
          return {
            contextTokens: est,
            ...baselineFields,
            estimated: true,
            ...(model ? { model } : {}),
            ...(msgTs ? { lastTurnAt: msgTs } : {}),
            ...transcriptFields,
            source: 'hermes'
          }
        }
      }
    } catch {
      // Ignore schema differences
    } finally {
      db.close()
    }
  }
  return null
}

function withFileTimestampFallback(
  parsed: ParsedTurnReading | null,
  filePath: string,
  source: string,
  includeTranscriptPath = true
): ContextReading | null {
  if (!parsed) return null
  const pathField = includeTranscriptPath ? { transcriptPath: filePath } : {}
  if (parsed.lastTurnAt) return { ...parsed, ...pathField, source }
  try {
    const mtimeMs = Math.round(statSync(filePath).mtimeMs)
    if (mtimeMs > 0) return { ...parsed, lastTurnAt: mtimeMs, ...pathField, source }
  } catch {
    // Ignore stat errors; keep reading without fallback timestamp.
  }
  return { ...parsed, ...pathField, source }
}

/**
 * Returns the latest turn's actual context token count, active model, cache TTL, and timestamp for a
 * CLI agent session across all supported Orca harnesses (including Windows WSL distros),
 * or null when unavailable.
 */
export async function readSessionContextTokens(
  agent: string,
  sessionId: string,
  hostId?: string,
  explicitHome?: string
): Promise<ContextReading | null> {
  if (!sessionId) return null
  const kind = agent.toLowerCase()
  const homes = resolveHomes(hostId, explicitHome)

  try {
    if (kind === 'omp') {
      const file = cachedFind(
        `omp:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.omp', 'agent', 'sessions')),
        (name, isDir) => !isDir && (name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`),
        2
      )
      if (!file) return null
      return withFileTimestampFallback(parseOmpOrPiReading(readTail(file)), file, 'omp')
    }

    if (kind === 'pi') {
      const file = cachedFind(
        `pi:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.pi', 'agent', 'sessions')),
        (name, isDir) => !isDir && (name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`),
        2
      )
      if (!file) return null
      return withFileTimestampFallback(parseOmpOrPiReading(readTail(file)), file, 'pi')
    }

    if (kind === 'codex') {
      const file = cachedFind(
        `codex:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.codex', 'sessions')),
        (name, isDir) => !isDir && (name.endsWith(`-${sessionId}.jsonl`) || name === `${sessionId}.jsonl`),
        4
      )
      if (!file) return null
      return withFileTimestampFallback(parseCodexTail(readTail(file)), file, 'codex')
    }

    if (kind === 'claude') {
      const file = cachedFind(
        `claude:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.claude', 'projects')),
        (name, isDir) => !isDir && name === `${sessionId}.jsonl`,
        2
      )
      if (!file) return null
      const tail = readTailWithMeta(file)
      return withFileTimestampFallback(
        parseClaudeReading(tail.text, { isTruncatedTail: tail.truncated }),
        file,
        'claude'
      )
    }

    if (kind === 'opencode' || kind === 'opencode2') {
      return await readOpenCodeContext(sessionId, homes, kind, explicitHome)
    }

    if (kind === 'grok') {
      const dir = cachedFind(
        `grok:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.grok', 'sessions')),
        (name, isDir) => isDir && name === sessionId,
        2
      )
      if (!dir) return null
      try {
        const signalsPath = join(dir, 'signals.json')
        return withFileTimestampFallback(
          parseGrokSignals(readFileSync(signalsPath, 'utf8')),
          signalsPath,
          'grok',
          false
        )
      } catch {
        return null
      }
    }

    if (kind === 'hermes') {
      return await readHermesContext(sessionId, homes, hostId, explicitHome)
    }

    if (kind === 'gemini') {
      const file = cachedFind(
        `gemini:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.gemini', 'tmp')),
        (name, isDir) => !isDir && name.endsWith('.json') && name.includes(sessionId),
        3
      )
      if (!file) return null
      return withFileTimestampFallback(parseGeminiReading(readFileSync(file, 'utf8')), file, 'gemini')
    }

    if (kind === 'qwen-code') {
      const file = cachedFind(
        `qwen:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.qwen', 'projects')),
        (name, isDir) => !isDir && name.endsWith('.jsonl') && name.includes(sessionId),
        3
      )
      if (!file) return null
      return withFileTimestampFallback(parseGenericUsageReading(readTail(file)), file, 'qwen-code')
    }

    if (kind === 'droid') {
      const file = cachedFind(
        `droid:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.factory', 'sessions')),
        (name, isDir) => !isDir && name.endsWith('.jsonl') && name.includes(sessionId),
        3
      )
      if (!file) return null
      return withFileTimestampFallback(parseGenericUsageReading(readTail(file)), file, 'droid')
    }

    if (kind === 'kimi') {
      const file = cachedFind(
        `kimi:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.kimi', 'sessions')),
        (name, isDir) => !isDir && name.endsWith('.jsonl') && name.includes(sessionId),
        3
      )
      if (!file) return null
      return withFileTimestampFallback(parseGenericUsageReading(readTail(file)), file, 'kimi')
    }
  } catch {
    return null
  }
  return null
}

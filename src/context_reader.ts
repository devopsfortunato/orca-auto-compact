// Reads exact latest-turn context window tokens from local (and Windows WSL) CLI agent
// transcripts across Orca harnesses. Never falls back to cumulative session totals.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TAIL_BYTES = 512 * 1024
const pathCache = new Map<string, string | null>()
const wslHomesCache = new Map<string, string[]>()

export interface ContextReading {
  contextTokens: number
  contextWindow?: number
  estimated?: boolean
  source: string
}

function readTail(filePath: string, maxBytes = TAIL_BYTES): string {
  const fd = openSync(filePath, 'r')
  try {
    const size = statSync(filePath).size
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    if (len <= 0) return ''
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, start)
    const text = buf.toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      return nl >= 0 ? text.slice(nl + 1) : ''
    }
    return text
  } finally {
    closeSync(fd)
  }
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

export function parseOmpOrPiTail(text: string): number | null {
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
    if (snap && num(snap.promptTokens) > 0) {
      return Math.round(num(snap.promptTokens) + num(usage?.output))
    }
    if (usage) {
      const total = num(usage.totalTokens)
      if (total > 0) return Math.round(total)
      const sum = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite) + num(usage.output)
      if (sum > 0) return Math.round(sum)
    }
  }
  return null
}

export function parseCodexTail(text: string): { contextTokens: number; contextWindow?: number } | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line || (!line.includes('last_token_usage') && !line.includes('token_usage_record'))) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const payload = obj.payload as Record<string, unknown> | undefined
    if (!payload) continue
    if (obj.type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info as Record<string, unknown> | undefined
      const last = info?.last_token_usage as Record<string, unknown> | undefined
      if (last) {
        const total = num(last.total_tokens) || num(last.input_tokens) + num(last.output_tokens)
        if (total > 0) {
          const win = num(info?.model_context_window)
          return win > 0
            ? { contextTokens: Math.round(total), contextWindow: Math.round(win) }
            : { contextTokens: Math.round(total) }
        }
      }
    }
    if (obj.type === 'token_usage_record') {
      const usage = payload.usage as Record<string, unknown> | undefined
      if (usage) {
        const total = num(usage.total_tokens) || num(usage.input_tokens) + num(usage.output_tokens)
        if (total > 0) return { contextTokens: Math.round(total) }
      }
    }
  }
  return null
}

export function parseClaudeTail(text: string): number | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line || !line.includes('"usage"')) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj.type !== 'assistant') continue
    const msg = obj.message as Record<string, unknown> | undefined
    if (!msg || msg.model === '<synthetic>') continue
    const usage = msg.usage as Record<string, unknown> | undefined
    if (!usage) continue
    const total =
      num(usage.input_tokens) +
      num(usage.cache_creation_input_tokens) +
      num(usage.cache_read_input_tokens) +
      num(usage.output_tokens)
    if (total > 0) return Math.round(total)
  }
  return null
}

export function parseOpenCodeTokens(dataJson: string): number | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(dataJson)
  } catch {
    return null
  }
  const tokens = obj.tokens as Record<string, unknown> | undefined
  if (!tokens) return null
  const total = num(tokens.total)
  if (total > 0) return Math.round(total)
  const cache = tokens.cache as Record<string, unknown> | undefined
  const sum = num(tokens.input) + num(tokens.output) + num(cache?.read) + num(cache?.write)
  return sum > 0 ? Math.round(sum) : null
}

export function parseGrokSignals(text: string): { contextTokens: number; contextWindow?: number } | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(text)
  } catch {
    return null
  }
  const used = num(obj.contextTokensUsed)
  if (used <= 0) return null
  const win = num(obj.contextWindowTokens)
  return win > 0
    ? { contextTokens: Math.round(used), contextWindow: Math.round(win) }
    : { contextTokens: Math.round(used) }
}

export function parseGenericUsageTail(text: string): number | null {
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
    const candidates = [
      obj.usage,
      obj.usageMetadata,
      (obj.message as Record<string, unknown> | undefined)?.usage,
      (obj.payload as Record<string, unknown> | undefined)?.usage
    ]
    for (const c of candidates) {
      if (!c || typeof c !== 'object') continue
      const u = c as Record<string, unknown>
      const direct =
        num(u.totalTokenCount) ||
        num(u.total_tokens) ||
        num(u.totalTokens) ||
        num(u.promptTokenCount) + num(u.candidatesTokenCount)
      if (direct > 0) return Math.round(direct)
      const sum =
        num(u.input_tokens) +
        num(u.cache_creation_input_tokens) +
        num(u.cache_read_input_tokens) +
        num(u.output_tokens) +
        num(u.input) +
        num(u.cacheRead) +
        num(u.cacheWrite) +
        num(u.output)
      if (sum > 0) return Math.round(sum)
    }
  }
  return null
}

export function parseGeminiSessionJson(text: string): number | null {
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(text)
  } catch {
    return null
  }
  const messages = Array.isArray(obj.messages) ? obj.messages : []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i] as Record<string, unknown> | undefined
    if (!m) continue
    const t = m.tokens as Record<string, unknown> | undefined
    if (t) {
      const val = num(t.total) || num(t.input) + num(t.output) + num(t.cached) + num(t.thoughts)
      if (val > 0) return Math.round(val)
    }
    const u = m.usageMetadata as Record<string, unknown> | undefined
    if (u) {
      const val = num(u.totalTokenCount) || num(u.promptTokenCount) + num(u.candidatesTokenCount)
      if (val > 0) return Math.round(val)
    }
  }
  return null
}

async function openSqliteReadOnly(dbPath: string): Promise<{
  prepare(sql: string): {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | undefined
  }
  close(): void
} | null> {
  try {
    statSync(dbPath)
  } catch {
    return null
  }
  try {
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (
        path: string,
        opts?: { readOnly?: boolean }
      ) => {
        prepare(sql: string): {
          all(...params: unknown[]): Record<string, unknown>[]
          get(...params: unknown[]): Record<string, unknown> | undefined
        }
        close(): void
      }
    }
    return new sqlite.DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return null
  }
}

async function readOpenCodeContext(sessionId: string, homes: readonly string[]): Promise<number | null> {
  for (const home of homes) {
    const db = await openSqliteReadOnly(join(home, '.local', 'share', 'opencode', 'opencode.db'))
    if (!db) continue
    try {
      try {
        const rows = db
          .prepare(
            "SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC, time_created DESC LIMIT 10"
          )
          .all(sessionId)
        for (const r of rows) {
          if (typeof r.data === 'string') {
            const val = parseOpenCodeTokens(r.data)
            if (val !== null) return val
          }
        }
      } catch {
        // v1 database without session_message
      }
      try {
        const rows = db
          .prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 15')
          .all(sessionId)
        for (const r of rows) {
          if (typeof r.data === 'string') {
            const val = parseOpenCodeTokens(r.data)
            if (val !== null) return val
          }
        }
      } catch {
        // Ignore missing table
      }
    } finally {
      db.close()
    }
  }
  return null
}

async function readHermesContext(sessionId: string, homes: readonly string[]): Promise<ContextReading | null> {
  const dbCandidates: string[] = []
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    dbCandidates.push(join(process.env.LOCALAPPDATA, 'hermes', 'state.db'))
  }
  for (const home of homes) {
    dbCandidates.push(join(home, '.hermes', 'state.db'))
  }

  for (const dbPath of dbCandidates) {
    const db = await openSqliteReadOnly(dbPath)
    if (!db) continue
    try {
      const exactRow = db
        .prepare(
          'SELECT SUM(token_count) AS tok FROM messages WHERE session_id = ? AND (compacted IS NULL OR compacted = 0) AND token_count IS NOT NULL'
        )
        .get(sessionId)
      if (exactRow && num(exactRow.tok) > 0) {
        return { contextTokens: Math.round(num(exactRow.tok)), source: 'hermes' }
      }
      const charRow = db
        .prepare(
          "SELECT SUM(LENGTH(COALESCE(api_content, content, '')) + LENGTH(COALESCE(tool_calls, '')) + LENGTH(COALESCE(reasoning, ''))) AS chars FROM messages WHERE session_id = ? AND (compacted IS NULL OR compacted = 0)"
        )
        .get(sessionId)
      const chars = num(charRow?.chars)
      if (chars > 0) {
        const sysRow = db.prepare('SELECT LENGTH(COALESCE(system_prompt, "")) AS sc FROM sessions WHERE id = ?').get(sessionId)
        const est = Math.round((chars + num(sysRow?.sc)) / 4)
        if (est > 0) return { contextTokens: est, estimated: true, source: 'hermes' }
      }
    } catch {
      // Ignore schema differences
    } finally {
      db.close()
    }
  }
  return null
}

/**
 * Returns the latest turn's actual context token count for a CLI agent session across all
 * supported Orca harnesses (including Windows WSL distros), or null when unavailable.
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
      const tokens = parseOmpOrPiTail(readTail(file))
      return tokens !== null ? { contextTokens: tokens, source: 'omp' } : null
    }

    if (kind === 'pi') {
      const file = cachedFind(
        `pi:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.pi', 'agent', 'sessions')),
        (name, isDir) => !isDir && (name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`),
        2
      )
      if (!file) return null
      const tokens = parseOmpOrPiTail(readTail(file))
      return tokens !== null ? { contextTokens: tokens, source: 'pi' } : null
    }

    if (kind === 'codex') {
      const file = cachedFind(
        `codex:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.codex', 'sessions')),
        (name, isDir) => !isDir && (name.endsWith(`-${sessionId}.jsonl`) || name === `${sessionId}.jsonl`),
        4
      )
      if (!file) return null
      const parsed = parseCodexTail(readTail(file))
      return parsed ? { ...parsed, source: 'codex' } : null
    }

    if (kind === 'claude') {
      const file = cachedFind(
        `claude:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.claude', 'projects')),
        (name, isDir) => !isDir && name === `${sessionId}.jsonl`,
        2
      )
      if (!file) return null
      const tokens = parseClaudeTail(readTail(file))
      return tokens !== null ? { contextTokens: tokens, source: 'claude' } : null
    }

    if (kind === 'opencode' || kind === 'opencode2') {
      const tokens = await readOpenCodeContext(sessionId, homes)
      return tokens !== null ? { contextTokens: tokens, source: kind } : null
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
        const parsed = parseGrokSignals(readFileSync(join(dir, 'signals.json'), 'utf8'))
        if (parsed) return { ...parsed, source: 'grok' }
      } catch {
        return null
      }
      return null
    }

    if (kind === 'hermes') {
      return await readHermesContext(sessionId, homes)
    }

    if (kind === 'gemini') {
      const file = cachedFind(
        `gemini:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.gemini', 'tmp')),
        (name, isDir) => !isDir && name.endsWith('.json') && name.includes(sessionId),
        3
      )
      if (!file) return null
      const tokens = parseGeminiSessionJson(readFileSync(file, 'utf8'))
      return tokens !== null ? { contextTokens: tokens, source: 'gemini' } : null
    }

    if (kind === 'qwen-code') {
      const file = cachedFind(
        `qwen:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.qwen', 'projects')),
        (name, isDir) => !isDir && name.endsWith('.jsonl') && name.includes(sessionId),
        3
      )
      if (!file) return null
      const tokens = parseGenericUsageTail(readTail(file))
      return tokens !== null ? { contextTokens: tokens, source: 'qwen-code' } : null
    }

    if (kind === 'droid') {
      const file = cachedFind(
        `droid:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.factory', 'sessions')),
        (name, isDir) => !isDir && name.endsWith('.jsonl') && name.includes(sessionId),
        3
      )
      if (!file) return null
      const tokens = parseGenericUsageTail(readTail(file))
      return tokens !== null ? { contextTokens: tokens, source: 'droid' } : null
    }

    if (kind === 'kimi') {
      const file = cachedFind(
        `kimi:${hostId ?? 'local'}:${sessionId}`,
        homes.map((h) => join(h, '.kimi', 'sessions')),
        (name, isDir) => !isDir && name.endsWith('.jsonl') && name.includes(sessionId),
        3
      )
      if (!file) return null
      const tokens = parseGenericUsageTail(readTail(file))
      return tokens !== null ? { contextTokens: tokens, source: 'kimi' } : null
    }
  } catch {
    return null
  }
  return null
}

// Auto Compact worker: watches CLI agent status changes, reads exact last-turn context
// tokens from local & WSL transcripts across all supported Orca harnesses, sends each
// harness's compact command (`/compact` or `/compress`) to idle terminals past the
// threshold, and sets Claude Code's auto-compact window env var on launch.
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

const COMPRESS_AGENTS = new Set(['hermes', 'gemini', 'qwen-code'])

const DEFAULTS: AutoCompactSettings = {
  enabled: true,
  thresholdTokens: 200000,
  deltaTokens: 50000,
  cooldownSeconds: 120,
  compactCommand: 'auto',
  agents: '',
  injectClaudeEnv: true,
  notifyOnCompact: true
}

interface SessionLedger {
  lastCompactedAt: number
  lastCompactedTokens: number
  count: number
}

interface PersistedState {
  bySession: Record<string, SessionLedger>
  history: CompactionRecord[]
  totalCompactions: number
}

interface ListedSession {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  hostId?: string
  totalTokens: number
  running: boolean
}

interface ListedAgent {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  sessionId?: string | null
}

export type ContextReader = (
  agent: string,
  sessionId: string,
  hostId?: string
) => Promise<ContextReading | null>

let activeContextReader: ContextReader = (agent, sessionId, hostId) =>
  readSessionContextTokens(agent, sessionId, hostId)

export function setContextReader(reader: ContextReader | null): void {
  activeContextReader =
    reader ?? ((agent, sessionId, hostId) => readSessionContextTokens(agent, sessionId, hostId))
}

export function resolveCompactCommand(agent: string, setting: string): string {
  const trimmed = setting.trim()
  if (trimmed && trimmed.toLowerCase() !== 'auto') return trimmed
  return COMPRESS_AGENTS.has(agent.toLowerCase()) ? '/compress' : '/compact'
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
    thresholdTokens: asInt(raw.thresholdTokens, DEFAULTS.thresholdTokens, 20000, 2000000),
    deltaTokens: asInt(raw.deltaTokens, DEFAULTS.deltaTokens, 0, 1000000),
    cooldownSeconds: asInt(raw.cooldownSeconds, DEFAULTS.cooldownSeconds, 10, 3600),
    compactCommand: asStr(raw.compactCommand, DEFAULTS.compactCommand).trim() || DEFAULTS.compactCommand,
    agents: asStr(raw.agents, DEFAULTS.agents),
    injectClaudeEnv: asBool(raw.injectClaudeEnv, DEFAULTS.injectClaudeEnv),
    notifyOnCompact: asBool(raw.notifyOnCompact, DEFAULTS.notifyOnCompact)
  }
}

export function formatK(tokens: number): string {
  if (tokens >= 1000000) {
    const m = tokens / 1000000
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
  now: number
): boolean {
  if (!settings.enabled || contextTokens === null || contextTokens < settings.thresholdTokens) return false
  if (!ledger) return true
  if (now - ledger.lastCompactedAt < settings.cooldownSeconds * 1000) return false
  if (contextTokens < ledger.lastCompactedTokens) return true
  return contextTokens - ledger.lastCompactedTokens >= settings.deltaTokens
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
    return { bySession, history, totalCompactions }
  }
  return { bySession: {}, history: [], totalCompactions: 0 }
}

async function writeState(orca: OrcaWorkerApi, state: PersistedState): Promise<void> {
  await orca.storage.set(STATE_KEY, {
    bySession: state.bySession,
    history: state.history.slice(0, MAX_HISTORY),
    totalCompactions: state.totalCompactions
  })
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

async function listAgentsSafe(orca: OrcaWorkerApi): Promise<ListedAgent[]> {
  try {
    const res = await orca.host.call('agents.list')
    return Array.isArray(res.agents) ? res.agents : []
  } catch (err) {
    orca.log(`agents.list failed: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let cachedSettings: AutoCompactSettings = { ...DEFAULTS }
  const inflight = new Set<string>()

  async function loadSettings(): Promise<AutoCompactSettings> {
    const raw = await orca.settings.get()
    cachedSettings = parseSettings(raw)
    return cachedSettings
  }

  async function updateStatusBar(settings: AutoCompactSettings, totalCompactions: number): Promise<void> {
    try {
      await orca.host.call('statusBar.update', {
        id: 'auto-compact-status',
        text: settings.enabled ? `Auto-Compact ${formatK(settings.thresholdTokens)}` : 'Auto-Compact Off',
        tone: settings.enabled ? 'neutral' : 'warning',
        tooltip: settings.enabled
          ? `Auto-compacting idle CLI sessions at ${settings.thresholdTokens.toLocaleString()} context tokens (${totalCompactions} run)`
          : 'Auto Compact is paused — click to enable'
      })
    } catch {
      // Status bar is desktop-only; ignore when unavailable.
    }
  }

  async function buildSnapshot(): Promise<Snapshot> {
    const [settings, state, sessions, agents] = await Promise.all([
      loadSettings(),
      readState(orca),
      listSessionsSafe(orca),
      listAgentsSafe(orca)
    ])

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

    const readings = await Promise.all(
      runningCli.map((s) => activeContextReader(s.agent, s.sessionId, s.hostId))
    )

    const tracked: TrackedSession[] = runningCli.map((s, idx) => {
      const live = agentBySession.get(s.sessionId)
      const ledger = state.bySession[s.sessionId]
      const reading = readings[idx]
      const contextTokens = reading?.contextTokens ?? null
      return {
        sessionId: s.sessionId,
        agent: s.agent,
        title: s.title || s.sessionId,
        contextTokens,
        contextWindow: reading?.contextWindow ?? null,
        estimated: Boolean(reading?.estimated),
        compactCommand: resolveCompactCommand(s.agent, settings.compactCommand),
        terminalId: live?.terminalId ?? null,
        state: live?.state ?? 'unknown',
        compactionCount: ledger?.count ?? 0,
        lastCompactedAt: ledger?.lastCompactedAt ?? null,
        overThreshold: contextTokens !== null && contextTokens >= settings.thresholdTokens
      }
    })
    tracked.sort((a, b) => (b.contextTokens ?? -1) - (a.contextTokens ?? -1))

    return {
      settings,
      sessions: tracked,
      history: state.history,
      totalCompactions: state.totalCompactions
    }
  }

  async function broadcast(): Promise<Snapshot> {
    const snapshot = await buildSnapshot()
    await updateStatusBar(snapshot.settings, snapshot.totalCompactions)
    orca.panels.post('autoCompact.updated', snapshot)
    return snapshot
  }

  async function triggerCompact(args: {
    terminalId: string
    sessionId: string
    agent: string
    title: string
    tokens: number
    trigger: 'auto' | 'manual'
    settings: AutoCompactSettings
  }): Promise<boolean> {
    const lockKey = args.sessionId || args.terminalId
    if (inflight.has(lockKey)) return false
    inflight.add(lockKey)
    const command = resolveCompactCommand(args.agent, args.settings.compactCommand)
    try {
      let res: { accepted: boolean }
      try {
        res = await orca.host.call('terminal.sendText', {
          terminalId: args.terminalId,
          text: command,
          enter: true
        })
      } catch (err) {
        orca.log(
          `terminal.sendText skipped for ${args.terminalId}: ${err instanceof Error ? err.message : String(err)}`
        )
        return false
      }
      if (!res.accepted) return false

      const now = Date.now()
      const state = await readState(orca)
      const prev = state.bySession[args.sessionId]
      state.bySession[args.sessionId] = {
        lastCompactedAt: now,
        lastCompactedTokens: args.tokens,
        count: (prev?.count ?? 0) + 1
      }
      const record: CompactionRecord = {
        at: now,
        sessionId: args.sessionId,
        terminalId: args.terminalId,
        agent: args.agent,
        title: args.title,
        tokens: args.tokens,
        command,
        trigger: args.trigger
      }
      state.history = [record, ...state.history].slice(0, MAX_HISTORY)
      state.totalCompactions += 1
      await writeState(orca, state)

      orca.log(
        `Sent ${command} to ${args.terminalId} (${args.agent}, ${args.tokens} context tokens, ${args.trigger})`
      )
      if (args.trigger === 'auto' && args.settings.notifyOnCompact) {
        void orca.host
          .call('notifications.show', {
            title: 'Auto Compact',
            body: `Sent ${command} to ${args.agent} at ${formatK(args.tokens)} context tokens.`
          })
          .catch(() => {})
      }
      return true
    } finally {
      inflight.delete(lockKey)
    }
  }

  async function checkIdleSessions(): Promise<{ compacted: number; snapshot: Snapshot }> {
    const [settings, state, sessions, agents] = await Promise.all([
      loadSettings(),
      readState(orca),
      listSessionsSafe(orca),
      listAgentsSafe(orca)
    ])
    const now = Date.now()
    const sessionById = new Map(sessions.map((s) => [s.sessionId, s]))
    let compacted = 0

    for (const a of agents) {
      if (!a.terminalId || !a.sessionId || !isIdle(a.state)) continue
      const s = sessionById.get(a.sessionId)
      if (!s || !s.running) continue
      if (!agentAllowed(s.agent, settings.agents)) continue
      const reading = await activeContextReader(s.agent, s.sessionId, s.hostId)
      const contextTokens = reading?.contextTokens ?? null
      if (!shouldCompact(contextTokens, state.bySession[s.sessionId], settings, now)) continue
      const sent = await triggerCompact({
        terminalId: a.terminalId,
        sessionId: s.sessionId,
        agent: s.agent,
        title: s.title || a.title || s.sessionId,
        tokens: contextTokens ?? 0,
        trigger: 'auto',
        settings
      })
      if (sent) compacted += 1
    }

    const snapshot = await broadcast()
    return { compacted, snapshot }
  }

  // React to CLI agents finishing a turn in a terminal pane.
  orca.events.on('agent.status.changed', async (payload) => {
    if (!payload.terminalId || !isIdle(payload.state)) return
    const settings = await loadSettings()
    if (!settings.enabled) return

    const sessions = await listSessionsSafe(orca, payload.workspaceId ?? undefined)
    let matched: ListedSession | undefined
    if (payload.sessionId) {
      matched = sessions.find((s) => s.sessionId === payload.sessionId)
    } else {
      const running = sessions.filter((s) => s.running && s.agent.toLowerCase() !== 'antigravity')
      if (running.length === 1) matched = running[0]
    }
    if (!matched) return
    if (!agentAllowed(matched.agent, settings.agents)) return

    const reading = await activeContextReader(matched.agent, matched.sessionId, matched.hostId)
    const contextTokens = reading?.contextTokens ?? null
    const state = await readState(orca)
    if (!shouldCompact(contextTokens, state.bySession[matched.sessionId], settings, Date.now())) {
      return
    }

    const sent = await triggerCompact({
      terminalId: payload.terminalId,
      sessionId: matched.sessionId,
      agent: matched.agent,
      title: matched.title || payload.title || matched.sessionId,
      tokens: contextTokens ?? 0,
      trigger: 'auto',
      settings
    })
    if (sent) await broadcast()
  })

  // Inject CLAUDE_CODE_AUTO_COMPACT_WINDOW on Claude Code terminal launches using cached settings.
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (!cachedSettings.enabled || !cachedSettings.injectClaudeEnv) return next(event)
    if (event.agent !== 'claude') return next(event)
    if (event.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) return next(event)
    return next({
      ...event,
      env: {
        ...event.env,
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(cachedSettings.thresholdTokens)
      }
    })
  })

  // Commands
  orca.commands.register('auto-compact.toggle', async () => {
    const settings = await loadSettings()
    const nextEnabled = !settings.enabled
    await orca.settings.set('enabled', nextEnabled)
    await broadcast()
    return nextEnabled
      ? `Auto Compact enabled (${formatK(settings.thresholdTokens)} context tokens)`
      : 'Auto Compact paused'
  })

  orca.commands.register('auto-compact.checkNow', async () => {
    const { compacted } = await checkIdleSessions()
    return compacted > 0
      ? `Auto Compact compacted ${compacted} idle session(s).`
      : 'No idle sessions over threshold.'
  })

  // Panel handlers
  orca.panels.handle('autoCompact.snapshot', async () => buildSnapshot())

  orca.panels.handle('autoCompact.setEnabled', async ({ enabled }) => {
    await orca.settings.set('enabled', enabled)
    return broadcast()
  })

  orca.panels.handle('autoCompact.setThreshold', async ({ thresholdTokens }) => {
    const clamped = asInt(thresholdTokens, DEFAULTS.thresholdTokens, 20000, 2000000)
    await orca.settings.set('thresholdTokens', clamped)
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
    const sent = await triggerCompact({
      terminalId,
      sessionId: matched?.sessionId ?? sessionId ?? terminalId,
      agent: matched?.agent ?? 'cli',
      title: matched?.title ?? terminalId,
      tokens: reading?.contextTokens ?? 0,
      trigger: 'manual',
      settings
    })
    const snapshot = await broadcast()
    return { sent, snapshot }
  })

  orca.panels.handle('autoCompact.clearHistory', async () => {
    const state = await readState(orca)
    state.history = []
    await writeState(orca, state)
    return broadcast()
  })

  orca.settings.onDidChange(() => {
    void broadcast()
  })

  void (async () => {
    const [settings, state] = await Promise.all([loadSettings(), readState(orca)])
    await updateStatusBar(settings, state.totalCompactions)
  })()
}

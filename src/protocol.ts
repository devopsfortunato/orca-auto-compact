// Shared panel <-> worker contract and types.
export interface AutoCompactSettings {
  enabled: boolean
  thresholdTokens: number
  deltaTokens: number
  cooldownSeconds: number
  compactCommand: string
  agents: string
  injectClaudeEnv: boolean
  injectCodexFlag: boolean
  respectModelCliffs: boolean
  ttlAwareCompaction: boolean
  ttlThresholdTokens: number
  ttlMinutesOverride: number
  notifyOnCompact: boolean
}

export interface TrackedSession {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  /** Model identifier reported by the harness transcript/DB, or null when unavailable. */
  model: string | null
  /** Current single-turn context window tokens from the latest turn, or null if unavailable. */
  contextTokens: number | null
  /** Model context window size when reported by the harness (e.g. Codex, Grok). */
  contextWindow: number | null
  /** Effective compaction threshold after model pricing-cliff cap, TTL lowering, and prefix-safe floor guard. */
  effectiveThreshold: number
  /** Non-null when model pricing-cliff protection lowered the threshold below settings.thresholdTokens. */
  cliffCapReason: string | null
  /** True when the prefix-safe floor guard raised effectiveThreshold to avoid thrashing. */
  floorGuarded: boolean
  /** True when TTL-aware compaction lowered effectiveThreshold because the prompt cache expired. */
  ttlLowered: boolean
  /** True when the session's prompt cache TTL has expired since lastTurnAt. */
  cacheStale: boolean
  /** Resolved prompt cache TTL in seconds (e.g. 3600 for Claude 1h, 300 for 5m), or null when unavailable. */
  cacheTtlSeconds: number | null
  /** True when contextTokens is estimated from uncompacted message text (e.g. Hermes). */
  estimated: boolean
  /** Epoch ms timestamp of the latest assistant turn observed in the transcript, or null. */
  lastTurnAt: number | null
  /** Resolved slash command sent for this harness (e.g. `/compact` or `/compress`). */
  compactCommand: string
  terminalId: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done' | 'unknown'
  /** Whether this session belongs to the currently focused workspace, or null if unknown. */
  inFocusedWorkspace: boolean | null
  /** True when auto-compaction was deferred because the session's workspace was unfocused. */
  pending: boolean
  compactionCount: number
  lastCompactedAt: number | null
  overThreshold: boolean
}

export interface CompactionRecord {
  at: number
  sessionId: string
  terminalId: string
  agent: string
  title: string
  model?: string | null
  tokens: number
  /** Observed post-compaction context tokens once context drops after compaction. */
  tokensAfter?: number | null
  command: string
  trigger: 'auto' | 'manual'
  /** True when compaction was triggered via TTL-aware stale-cache threshold lowering. */
  staleCache?: boolean
}

export interface Snapshot {
  settings: AutoCompactSettings
  sessions: TrackedSession[]
  history: CompactionRecord[]
  totalCompactions: number
  /** Count of sessions queued for auto-compaction once their workspace becomes focused. */
  pendingCount: number
  /** Verified cumulative context tokens trimmed across compactions with measured post-compaction drops. */
  totalTokensTrimmed: number
  /** Most recent actionable send/deferral status message, or null when clear. */
  lastError: string | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Current settings, running CLI sessions, and compaction history. */
    'autoCompact.snapshot': { output: Snapshot }
    /** Enable or pause automatic compaction. */
    'autoCompact.setEnabled': { input: { enabled: boolean }; output: Snapshot }
    /** Update the token threshold setting. */
    'autoCompact.setThreshold': { input: { thresholdTokens: number }; output: Snapshot }
    /** Toggle model pricing-cliff protection. */
    'autoCompact.setRespectModelCliffs': { input: { respectModelCliffs: boolean }; output: Snapshot }
    /** Toggle TTL-aware stale-cache compaction. */
    'autoCompact.setTtlAware': { input: { ttlAwareCompaction: boolean }; output: Snapshot }
    /** Scan running sessions now and compact any idle ones over threshold. */
    'autoCompact.checkNow': { output: { compacted: number; pending: number; snapshot: Snapshot } }
    /** Manually send the compact command to one idle terminal session. */
    'autoCompact.compactSession': {
      input: { terminalId: string; sessionId?: string }
      output: { sent: boolean; reason?: string; snapshot: Snapshot }
    }
    /** Clear the stored compaction history log. */
    'autoCompact.clearHistory': { output: Snapshot }
  }

  interface PluginPanelEvents {
    /** Broadcast whenever settings, sessions, or compaction history change. */
    'autoCompact.updated': Snapshot
  }
}

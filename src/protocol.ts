// Shared panel <-> worker contract and types.
export interface AutoCompactSettings {
  enabled: boolean
  thresholdTokens: number
  deltaTokens: number
  cooldownSeconds: number
  compactCommand: string
  agents: string
  injectClaudeEnv: boolean
  notifyOnCompact: boolean
}

export interface TrackedSession {
  sessionId: string
  agent: string
  title: string
  /** Current single-turn context window tokens from the latest turn, or null if unavailable. */
  contextTokens: number | null
  /** Model context window size when reported by the harness (e.g. Codex, Grok). */
  contextWindow: number | null
  /** True when contextTokens is estimated from uncompacted message text (e.g. Hermes). */
  estimated: boolean
  /** Resolved slash command sent for this harness (e.g. `/compact` or `/compress`). */
  compactCommand: string
  terminalId: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done' | 'unknown'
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
  tokens: number
  command: string
  trigger: 'auto' | 'manual'
}

export interface Snapshot {
  settings: AutoCompactSettings
  sessions: TrackedSession[]
  history: CompactionRecord[]
  totalCompactions: number
}

declare module 'orca' {
  interface PluginRequests {
    /** Current settings, running CLI sessions, and compaction history. */
    'autoCompact.snapshot': { output: Snapshot }
    /** Enable or pause automatic compaction. */
    'autoCompact.setEnabled': { input: { enabled: boolean }; output: Snapshot }
    /** Update the token threshold setting. */
    'autoCompact.setThreshold': { input: { thresholdTokens: number }; output: Snapshot }
    /** Scan running sessions now and compact any idle ones over threshold. */
    'autoCompact.checkNow': { output: { compacted: number; snapshot: Snapshot } }
    /** Manually send the compact command to one idle terminal session. */
    'autoCompact.compactSession': {
      input: { terminalId: string; sessionId?: string }
      output: { sent: boolean; snapshot: Snapshot }
    }
    /** Clear the stored compaction history log. */
    'autoCompact.clearHistory': { output: Snapshot }
  }

  interface PluginPanelEvents {
    /** Broadcast whenever settings, sessions, or compaction history change. */
    'autoCompact.updated': Snapshot
  }
}

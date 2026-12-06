// Shared panel <-> worker contract and types.
export type SessionPhase =
  | 'PHASE_COMPLETE'
  | 'ACTIVE_DEBUG'
  | 'STUCK_ERROR_LOOP'
  | 'END_OF_SESSION_LIKELY'
  | 'NEUTRAL'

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
  structuredFocusPrompt: boolean
  phaseAwareTriggers: boolean
  adaptivePrefixThreshold: boolean
  workingHeadroomTokens: number
  ompUseBackgroundHandoff: boolean
  claudeIngressGuardrails: boolean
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
  /** Effective compaction threshold after adaptive sizing, pricing-cliff cap, TTL lowering, and floor guard. */
  effectiveThreshold: number
  /** Non-null when model pricing-cliff protection lowered the threshold below the warm target. */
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
  /** Best observed static system + MCP tool-schema prefix tokens for this session, or null when unknown. */
  observedPrefixTokens: number | null
  /** True when observed static prefix is >= 45k tokens or >= 30% of effectiveThreshold. */
  prefixBloated: boolean
  /** True when adaptive prefix-relative sizing determined effectiveThreshold. */
  adaptiveApplied: boolean
  /** Lower bound of the phase-aware soft band (`max(floorSafeMin, round(0.85 * effectiveThreshold))`). */
  softThreshold: number
  /** Current live session phase inferred from recent tool trajectory. */
  phase: SessionPhase
  /** True when this harness accepts inline focus text on `/compact` or `/compress`. */
  focusCapable: boolean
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
  /** True when structured preservation anchors were appended to the compact command. */
  focusPromptUsed?: boolean
  /** Trigger decision reason (e.g. 'phase-complete-soft-band', 'error-loop-recovery', 'hard-ceiling', 'stale-cache', 'manual'). */
  triggerReason?: string
  /** Session phase observed when compaction triggered. */
  phase?: string
  /** Read-tool share across recent tool events immediately before compaction (0..1), or null. */
  preCompactReadShare?: number | null
  /** Read-tool share observed over the post-compaction 3-turn verification window (0..1), or null. */
  postCompactReadShare?: number | null
  /** Completed turns observed since this compaction. */
  turnsAfterCompact?: number | null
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
  /** Ready-to-copy CLAUDE.md Compact Instructions snippet (provided by worker so panel stays browser-safe). */
  claudeCompactSnippet: string
  /** Average post/pre read-call share ratio across completed 3-turn amnesia windows, or null when none measured. */
  amnesiaAvgRatio: number | null
  /** Count of recorded compactions on exited sessions that had fewer than 10 subsequent turns. */
  wastedCompactionCount: number
}

declare module 'orca' {
  interface PluginRequests {
    /** Current settings, running CLI sessions, and compaction history. */
    'autoCompact.snapshot': { output: Snapshot }
    /** Enable or pause automatic compaction. */
    'autoCompact.setEnabled': { input: { enabled: boolean }; output: Snapshot }
    /** Update the token threshold setting (optionally toggling adaptive prefix sizing). */
    'autoCompact.setThreshold': {
      input: { thresholdTokens: number; adaptivePrefixThreshold?: boolean }
      output: Snapshot
    }
    /** Toggle model pricing-cliff protection. */
    'autoCompact.setRespectModelCliffs': { input: { respectModelCliffs: boolean }; output: Snapshot }
    /** Toggle TTL-aware stale-cache compaction. */
    'autoCompact.setTtlAware': { input: { ttlAwareCompaction: boolean }; output: Snapshot }
    /** Toggle deterministic structured focus prompts on focus-capable harnesses. */
    'autoCompact.setStructuredFocus': { input: { structuredFocusPrompt: boolean }; output: Snapshot }
    /** Toggle phase-aware 3-zone compaction timing. */
    'autoCompact.setPhaseAware': { input: { phaseAwareTriggers: boolean }; output: Snapshot }
    /** Toggle adaptive prefix-relative threshold sizing (and optionally update working headroom). */
    'autoCompact.setAdaptivePrefix': {
      input: { adaptivePrefixThreshold: boolean; workingHeadroomTokens?: number }
      output: Snapshot
    }
    /** Toggle OMP background `/compact handoff` mode. */
    'autoCompact.setOmpHandoff': { input: { ompUseBackgroundHandoff: boolean }; output: Snapshot }
    /** Toggle conservative local Claude Code `Read` large-file guardrail (`agent.tool.before`). */
    'autoCompact.setClaudeGuardrails': { input: { claudeIngressGuardrails: boolean }; output: Snapshot }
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

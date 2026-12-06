// Scenarios rendered by `orca plugin check` against the real worker on a fresh mock host.
import { defineCheck } from 'orca/testing'

const BASE_RESULTS = {
  'statusBar.update': { ok: true },
  'terminal.sendText': { accepted: true },
  'notifications.show': { delivered: true },
  'workspace.readContext': {
    workspaceId: 'ws-1',
    branch: 'main',
    displayName: 'main',
    terminals: [
      { id: 'term-1', title: 'Claude Code' },
      { id: 'term-2', title: 'Codex' },
      { id: 'term-3', title: 'Hermes' }
    ]
  }
}

export default defineCheck({
  empty: {
    results: {
      ...BASE_RESULTS,
      'agent.listSessions': { sessions: [], truncated: false },
      'agents.list': { agents: [] }
    }
  },
  active: {
    settings: {
      enabled: true,
      thresholdTokens: 200000,
      compactCommand: 'auto',
      agents: '',
      injectClaudeEnv: true,
      injectCodexFlag: true,
      respectModelCliffs: true,
      ttlAwareCompaction: true,
      ttlThresholdTokens: 150000,
      ttlMinutesOverride: 0,
      structuredFocusPrompt: true,
      phaseAwareTriggers: true,
      adaptivePrefixThreshold: true,
      workingHeadroomTokens: 135000,
      ompUseBackgroundHandoff: false,
      claudeIngressGuardrails: false
    },
    storage: {
      autoCompactState: {
        bySession: {
          'sess-1': {
            lastCompactedAt: 1796504000000,
            lastCompactedTokens: 210000,
            count: 1,
            postCompactionMinTokens: 92000,
            hasDippedBelowThreshold: true,
            observedFloorTokens: 92000,
            observedPrefixTokens: 67000,
            canonicalGoal: 'Refactor streaming parser without breaking wire format',
            canonicalConstraints: ['Do not edit public protocol types'],
            debugGraceUsed: false,
            turnsSinceLastCompact: 4
          },
          'sess-3': {
            lastCompactedAt: 1796502000000,
            lastCompactedTokens: 205000,
            count: 1,
            postCompactionMinTokens: 84000,
            hasDippedBelowThreshold: true,
            observedFloorTokens: 84000,
            observedPrefixTokens: 22000,
            debugGraceUsed: false,
            turnsSinceLastCompact: 6
          }
        },
        history: [
          {
            at: 1796504000000,
            sessionId: 'sess-1',
            terminalId: 'term-1',
            agent: 'claude',
            title: 'Refactor streaming parser',
            model: 'claude-opus-5-5',
            tokens: 210000,
            tokensAfter: 92000,
            command: '/compact Preserve: (1) Rules [verbatim]: Do not edit public protocol types',
            trigger: 'auto',
            focusPromptUsed: true,
            triggerReason: 'phase-complete-soft-band',
            phase: 'PHASE_COMPLETE',
            preCompactReadShare: 0.1,
            postCompactReadShare: 0.12,
            turnsAfterCompact: 4
          },
          {
            at: 1796502000000,
            sessionId: 'sess-3',
            terminalId: 'term-3',
            agent: 'hermes',
            title: 'Draft API migration plan',
            model: 'claude-sonnet-5-5',
            tokens: 168000,
            tokensAfter: 84000,
            command: '/compress Preserve: (1) Active goal: Draft API migration plan',
            trigger: 'auto',
            staleCache: true,
            focusPromptUsed: true,
            triggerReason: 'stale-cache',
            phase: 'NEUTRAL',
            preCompactReadShare: 0.2,
            postCompactReadShare: 0.24,
            turnsAfterCompact: 5
          },
          {
            at: 1796500000000,
            sessionId: 'sess-exited',
            terminalId: 'term-9',
            agent: 'codex',
            title: 'Quick schema check',
            model: 'gpt-6.2-sol',
            tokens: 204000,
            tokensAfter: 98000,
            command: '/compact',
            trigger: 'auto',
            focusPromptUsed: false,
            triggerReason: 'hard-ceiling',
            phase: 'NEUTRAL',
            preCompactReadShare: null,
            postCompactReadShare: null,
            turnsAfterCompact: 4
          }
        ],
        totalCompactions: 3,
        totalTokensTrimmed: 308000,
        pending: {},
        lastError: null
      }
    },
    results: {
      ...BASE_RESULTS,
      'agent.listSessions': {
        sessions: [
          {
            sessionId: 'sess-1',
            agent: 'claude',
            title: 'Refactor streaming parser',
            workspaceId: 'ws-1',
            hostId: 'local',
            branch: 'main',
            createdAt: 1764340000000,
            updatedAt: 1764350100000,
            messageCount: 38,
            totalTokens: 224000,
            running: true
          },
          {
            sessionId: 'sess-2',
            agent: 'codex',
            title: 'Review cache invalidation',
            workspaceId: 'ws-1',
            hostId: 'local',
            branch: 'main',
            createdAt: 1764345000000,
            updatedAt: 1764350200000,
            messageCount: 12,
            totalTokens: 84000,
            running: true
          },
          {
            sessionId: 'sess-3',
            agent: 'hermes',
            title: 'Draft API migration plan',
            workspaceId: 'ws-1',
            hostId: 'local',
            branch: 'main',
            createdAt: 1764346000000,
            updatedAt: 1764350250000,
            messageCount: 18,
            totalTokens: 205000,
            running: true
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: 'term-1',
            title: 'Claude Code',
            agent: 'claude',
            state: 'waiting',
            stateStartedAt: 1764350100000,
            sessionId: 'sess-1'
          },
          {
            terminalId: 'term-2',
            title: 'Codex',
            agent: 'codex',
            state: 'working',
            stateStartedAt: 1764350200000,
            sessionId: 'sess-2'
          },
          {
            terminalId: 'term-3',
            title: 'Hermes',
            agent: 'hermes',
            state: 'waiting',
            stateStartedAt: 1764350250000,
            sessionId: 'sess-3'
          }
        ]
      }
    }
  },
  paused: {
    settings: {
      enabled: false,
      thresholdTokens: 200000,
      adaptivePrefixThreshold: false
    },
    results: {
      ...BASE_RESULTS,
      'agent.listSessions': { sessions: [], truncated: false },
      'agents.list': { agents: [] }
    }
  }
})

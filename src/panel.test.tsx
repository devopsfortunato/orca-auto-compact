import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AutoCompactSettings, Snapshot, TrackedSession } from './protocol'

const SAMPLE_CLAUDE_SNIPPET = [
  '## Compact Instructions',
  '',
  'When compacting this conversation, preserve the following in order:',
  '1. **User constraints & prohibitions (verbatim):** Keep every explicit "do not" rule intact.',
  '2. **Active objective (place last):** Restate the current goal and next verification step.'
].join('\n')

function makeSettings(overrides: Partial<AutoCompactSettings> = {}): AutoCompactSettings {
  return {
    enabled: true,
    thresholdTokens: 200000,
    deltaTokens: 50000,
    cooldownSeconds: 120,
    compactCommand: 'auto',
    agents: '',
    injectClaudeEnv: true,
    injectCodexFlag: true,
    respectModelCliffs: true,
    ttlAwareCompaction: true,
    ttlThresholdTokens: 150000,
    ttlMinutesOverride: 0,
    notifyOnCompact: true,
    structuredFocusPrompt: true,
    phaseAwareTriggers: true,
    adaptivePrefixThreshold: true,
    workingHeadroomTokens: 135000,
    ompUseBackgroundHandoff: false,
    claudeIngressGuardrails: false,
    ...overrides
  }
}

function makeSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    sessionId: 'sess-1',
    agent: 'claude',
    title: 'Refactor streaming parser',
    workspaceId: 'ws-1',
    model: 'claude-opus-5-5',
    contextTokens: 218000,
    contextWindow: null,
    effectiveThreshold: 202000,
    cliffCapReason: null,
    floorGuarded: false,
    ttlLowered: false,
    cacheStale: false,
    cacheTtlSeconds: 3600,
    estimated: false,
    lastTurnAt: 1764350000000,
    compactCommand: '/compact',
    terminalId: 'term-1',
    state: 'waiting',
    inFocusedWorkspace: true,
    pending: false,
    compactionCount: 0,
    lastCompactedAt: null,
    overThreshold: true,
    observedPrefixTokens: 67000,
    prefixBloated: true,
    adaptiveApplied: true,
    softThreshold: 171700,
    phase: 'PHASE_COMPLETE',
    focusCapable: true,
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    settings: makeSettings(),
    sessions: [
      makeSession(),
      makeSession({
        sessionId: 'sess-2',
        agent: 'grok',
        title: 'Audit SQL queries',
        workspaceId: 'ws-2',
        model: 'grok-4.7',
        contextTokens: 184000,
        contextWindow: 256000,
        effectiveThreshold: 180000,
        cliffCapReason: 'Grok 4.7 200k 2x cliff',
        cacheTtlSeconds: 300,
        terminalId: 'term-2',
        inFocusedWorkspace: false,
        pending: true,
        observedPrefixTokens: 24000,
        prefixBloated: false,
        adaptiveApplied: false,
        softThreshold: 153000,
        phase: 'STUCK_ERROR_LOOP',
        focusCapable: false
      }),
      makeSession({
        sessionId: 'sess-3',
        agent: 'hermes',
        title: 'Draft migration guide',
        workspaceId: 'ws-1',
        model: 'claude-sonnet-5-5',
        contextTokens: 162000,
        contextWindow: null,
        effectiveThreshold: 150000,
        ttlLowered: true,
        cacheStale: true,
        cacheTtlSeconds: 300,
        estimated: true,
        lastTurnAt: 1764340000000,
        compactCommand: '/compress',
        terminalId: 'term-3',
        observedPrefixTokens: 18000,
        prefixBloated: false,
        adaptiveApplied: false,
        softThreshold: 127500,
        phase: 'NEUTRAL',
        focusCapable: true
      })
    ],
    history: [
      {
        at: 1764349000000,
        sessionId: 'sess-1',
        terminalId: 'term-1',
        agent: 'claude',
        title: 'Refactor streaming parser',
        model: 'claude-opus-5-5',
        tokens: 168000,
        tokensAfter: 92000,
        command: '/compact Preserve: (1) Rules [verbatim]: Do not alter wire format',
        trigger: 'auto',
        staleCache: true,
        focusPromptUsed: true,
        triggerReason: 'phase-complete-soft-band',
        phase: 'PHASE_COMPLETE',
        preCompactReadShare: 0.1,
        postCompactReadShare: 0.12,
        turnsAfterCompact: 4
      }
    ],
    totalCompactions: 1,
    pendingCount: 1,
    totalTokensTrimmed: 76000,
    lastError: 'Deferred Audit SQL queries (184k): workspace unfocused — will auto-compact when focused.',
    claudeCompactSnippet: SAMPLE_CLAUDE_SNIPPET,
    amnesiaAvgRatio: 1.2,
    wastedCompactionCount: 1,
    ...overrides
  }
}

test('v0.3 preset bar (Auto vs fixed), smart policy toggles, telemetry, and history actions invoke exact RPCs', async () => {
  let snap = makeSnapshot()
  let compactCalls = 0
  const calls: Array<{ method: string; input: unknown }> = []

  const host = mockHost({
    requests: {
      'autoCompact.snapshot': () => snap,
      'autoCompact.setEnabled': (input) => {
        calls.push({ method: 'autoCompact.setEnabled', input })
        snap = { ...snap, settings: { ...snap.settings, enabled: input.enabled } }
        return snap
      },
      'autoCompact.setRespectModelCliffs': (input) => {
        calls.push({ method: 'autoCompact.setRespectModelCliffs', input })
        snap = {
          ...snap,
          settings: { ...snap.settings, respectModelCliffs: input.respectModelCliffs }
        }
        return snap
      },
      'autoCompact.setTtlAware': (input) => {
        calls.push({ method: 'autoCompact.setTtlAware', input })
        snap = {
          ...snap,
          settings: { ...snap.settings, ttlAwareCompaction: input.ttlAwareCompaction }
        }
        return snap
      },
      'autoCompact.setStructuredFocus': (input) => {
        calls.push({ method: 'autoCompact.setStructuredFocus', input })
        snap = {
          ...snap,
          settings: { ...snap.settings, structuredFocusPrompt: input.structuredFocusPrompt }
        }
        return snap
      },
      'autoCompact.setPhaseAware': (input) => {
        calls.push({ method: 'autoCompact.setPhaseAware', input })
        snap = {
          ...snap,
          settings: { ...snap.settings, phaseAwareTriggers: input.phaseAwareTriggers }
        }
        return snap
      },
      'autoCompact.setAdaptivePrefix': (input) => {
        calls.push({ method: 'autoCompact.setAdaptivePrefix', input })
        snap = {
          ...snap,
          settings: {
            ...snap.settings,
            adaptivePrefixThreshold: input.adaptivePrefixThreshold
          }
        }
        return snap
      },
      'autoCompact.setThreshold': (input) => {
        calls.push({ method: 'autoCompact.setThreshold', input })
        snap = {
          ...snap,
          settings: {
            ...snap.settings,
            thresholdTokens: input.thresholdTokens,
            adaptivePrefixThreshold:
              typeof input.adaptivePrefixThreshold === 'boolean'
                ? input.adaptivePrefixThreshold
                : snap.settings.adaptivePrefixThreshold
          }
        }
        return snap
      },
      'autoCompact.checkNow': () => ({ compacted: 0, pending: snap.pendingCount, snapshot: snap }),
      'autoCompact.compactSession': ({ terminalId }) => {
        compactCalls += 1
        snap = {
          ...snap,
          totalCompactions: snap.totalCompactions + 1,
          history: [
            {
              at: 1764350000000,
              sessionId: 'sess-1',
              terminalId,
              agent: 'claude',
              title: 'Refactor streaming parser',
              model: 'claude-opus-5-5',
              tokens: 218000,
              tokensAfter: null,
              command: '/compact',
              trigger: 'manual',
              focusPromptUsed: false,
              triggerReason: 'manual',
              phase: 'NEUTRAL'
            },
            ...snap.history
          ]
        }
        return { sent: true, snapshot: snap }
      },
      'autoCompact.clearHistory': () => {
        snap = { ...snap, history: [], lastError: null }
        return snap
      }
    }
  })

  const view = await mount(panel, { host })

  // Header & preset bar (Auto highlighted active initially)
  assert.ok(view.find({ text: 'Active · Auto' }))
  const autoBtnInitial = view.find({ type: 'Button', text: 'Auto' })
  const preset220Initial = view.find({ type: 'Button', text: '220k' })
  assert.ok(autoBtnInitial)
  assert.ok(preset220Initial)
  assert.equal(autoBtnInitial.props.variant, 'solid')
  assert.equal(preset220Initial.props.variant, 'outline')
  assert.ok(view.find({ type: 'Button', text: '150k' }))
  assert.ok(view.find({ type: 'Button', text: '200k' }))
  assert.ok(view.find({ type: 'Button', text: '250k' }))
  assert.equal(view.find({ text: '100k' }), null)

  // Summary telemetry badges
  assert.ok(view.find({ text: '1 compacted' }))
  assert.ok(view.find({ text: '1 pending focus' }))
  assert.ok(view.find({ text: '76k trimmed' }))
  assert.ok(view.find({ text: 'Post-compact read ratio 1.2x' }))
  assert.ok(view.find({ text: '1 wasted (<10 turns)' }))

  // Live sessions & compact history tags (long focus prompt stripped to short command head)
  assert.ok(view.find({ text: 'Pending' }))
  assert.ok(view.find({ text: 'Cap 180k' }))
  assert.ok(view.find({ text: 'Stale cache' }))
  assert.ok(view.find({ text: 'TTL 150k' }))
  assert.ok(view.find({ text: 'Auto 202k' }))
  assert.ok(view.find({ label: 'Refactor streaming parser' }))
  assert.ok(view.find({ text: '184k / 256k' }))
  assert.ok(view.find({ text: '~162k' }))
  assert.ok(view.find({ text: /\(focus, stale cache, clean boundary\)/ }))
  assert.equal(view.find({ text: /Do not alter wire format/ }), null)

  // Fixed preset button disables adaptive mode, highlights 220k, and updates threshold
  await view.press({ type: 'Button', text: '220k' })
  assert.ok(view.find({ text: 'Active · 220k' }))
  assert.equal(view.find({ type: 'Button', text: 'Auto' })?.props.variant, 'outline')
  assert.equal(view.find({ type: 'Button', text: '220k' })?.props.variant, 'solid')
  assert.deepEqual(calls.at(-1), {
    method: 'autoCompact.setThreshold',
    input: { thresholdTokens: 220000, adaptivePrefixThreshold: false }
  })

  // Auto preset button re-enables adaptive prefix sizing and restores active highlight
  await view.press({ type: 'Button', text: 'Auto' })
  assert.ok(view.find({ text: 'Active · Auto' }))
  assert.equal(view.find({ type: 'Button', text: 'Auto' })?.props.variant, 'solid')
  assert.equal(view.find({ type: 'Button', text: '220k' })?.props.variant, 'outline')
  assert.deepEqual(calls.at(-1), {
    method: 'autoCompact.setAdaptivePrefix',
    input: { adaptivePrefixThreshold: true }
  })

  // Smart focus & Phase triggers toggles
  await view.toggle({ label: 'Smart focus' })
  assert.deepEqual(calls.at(-1), {
    method: 'autoCompact.setStructuredFocus',
    input: { structuredFocusPrompt: false }
  })

  await view.toggle({ label: 'Phase triggers' })
  assert.deepEqual(calls.at(-1), {
    method: 'autoCompact.setPhaseAware',
    input: { phaseAwareTriggers: false }
  })

  // Existing policy toggles
  await view.toggle({ label: 'Model cliffs' })
  assert.equal(snap.settings.respectModelCliffs, false)

  await view.toggle({ label: 'TTL stale 150k' })
  assert.equal(snap.settings.ttlAwareCompaction, false)

  await view.toggle({ label: 'Auto-compact idle sessions' })
  assert.ok(view.find({ text: 'Paused' }))

  // Manual compact & clear history
  const compactBtns = view.findAll({ type: 'Button', text: 'Compact' })
  assert.ok(compactBtns.length >= 1)
  await view.press(compactBtns[0])
  assert.equal(compactCalls, 1)
  assert.ok(view.find({ text: 'Clear history' }))

  await view.press({ text: 'Clear history' })
  assert.ok(view.find({ label: 'No compactions yet' }))

  // Worker push updates header and hides null/zero telemetry badges
  await view.post(
    'autoCompact.updated',
    makeSnapshot({
      settings: makeSettings({ enabled: true, thresholdTokens: 200000, adaptivePrefixThreshold: false }),
      amnesiaAvgRatio: null,
      wastedCompactionCount: 0
    })
  )
  assert.ok(view.find({ text: 'Active · 200k' }))
  assert.equal(view.find({ text: /Post-compact read ratio/ }), null)
  assert.equal(view.find({ text: /wasted/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders non-neutral phase badges, focus capability metadata, and prefix bloat warning only when bloated', async () => {
  const snap = makeSnapshot({
    sessions: [
      makeSession({
        sessionId: 's-clean',
        agent: 'claude',
        title: 'Clean task',
        phase: 'PHASE_COMPLETE',
        observedPrefixTokens: 67000,
        effectiveThreshold: 202000,
        prefixBloated: true,
        adaptiveApplied: true,
        focusCapable: true
      }),
      makeSession({
        sessionId: 's-debug',
        agent: 'omp',
        title: 'Debug session',
        phase: 'ACTIVE_DEBUG',
        observedPrefixTokens: 20000,
        effectiveThreshold: 155000,
        prefixBloated: false,
        adaptiveApplied: true,
        focusCapable: true
      }),
      makeSession({
        sessionId: 's-loop',
        agent: 'opencode',
        title: 'Stuck build',
        phase: 'STUCK_ERROR_LOOP',
        observedPrefixTokens: 18000,
        effectiveThreshold: 153000,
        prefixBloated: false,
        adaptiveApplied: false,
        focusCapable: false
      }),
      makeSession({
        sessionId: 's-wrap',
        agent: 'codex',
        title: 'Final PR summary',
        phase: 'END_OF_SESSION_LIKELY',
        observedPrefixTokens: 29000,
        effectiveThreshold: 164000,
        prefixBloated: false,
        adaptiveApplied: true,
        focusCapable: false
      }),
      makeSession({
        sessionId: 's-neutral',
        agent: 'pi',
        title: 'Neutral exploration',
        phase: 'NEUTRAL',
        observedPrefixTokens: 15000,
        effectiveThreshold: 150000,
        prefixBloated: false,
        adaptiveApplied: false,
        focusCapable: true
      })
    ]
  })

  const host = mockHost({
    requests: {
      'autoCompact.snapshot': () => snap
    }
  })

  const view = await mount(panel, { host })

  // All four non-neutral phase badges render
  assert.ok(view.find({ text: 'Clean boundary' }))
  assert.ok(view.find({ text: 'Debugging' }))
  assert.ok(view.find({ text: 'Error loop' }))
  assert.ok(view.find({ text: 'Wrap-up' }))

  // Focus vs bare metadata appears in session rows
  assert.ok(view.find({ text: /claude .* · focus/ }))
  assert.ok(view.find({ text: /opencode .* · bare \/compact/ }))

  // Prefix bloat amber warning renders for the bloated session (67k / 202k = 33%)
  assert.ok(
    view.find({
      text: 'Static prefix 67k (33% of cap) — disable unused MCP servers to cut Turn-1 cost'
    })
  )

  // When prefixBloated is false for every session, warning disappears completely
  await view.post(
    'autoCompact.updated',
    makeSnapshot({
      sessions: snap.sessions.map((s) => ({ ...s, prefixBloated: false }))
    })
  )
  assert.equal(view.find({ text: /Static prefix/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Advanced & CLAUDE.md collapsible stays collapsed by default and reveals snippet and toggles on expand', async () => {
  let snap = makeSnapshot()
  const calls: Array<{ method: string; input: unknown }> = []

  const host = mockHost({
    requests: {
      'autoCompact.snapshot': () => snap,
      'autoCompact.setOmpHandoff': (input) => {
        calls.push({ method: 'autoCompact.setOmpHandoff', input })
        snap = {
          ...snap,
          settings: { ...snap.settings, ompUseBackgroundHandoff: input.ompUseBackgroundHandoff }
        }
        return snap
      },
      'autoCompact.setClaudeGuardrails': (input) => {
        calls.push({ method: 'autoCompact.setClaudeGuardrails', input })
        snap = {
          ...snap,
          settings: { ...snap.settings, claudeIngressGuardrails: input.claudeIngressGuardrails }
        }
        return snap
      }
    }
  })

  const view = await mount(panel, { host })

  // Collapsed by default: inner switches and snippet are hidden
  assert.ok(view.find({ type: 'Collapsible', label: 'Advanced & CLAUDE.md' }))
  assert.equal(view.find({ label: 'OMP bg handoff' }), null)
  assert.equal(view.find({ label: 'Claude >250KB Read guard' }), null)
  assert.equal(view.find({ type: 'CodeView' }), null)

  // Expand the collapsible section
  await view.toggle({ type: 'Collapsible', label: 'Advanced & CLAUDE.md' })

  assert.ok(view.find({ label: 'OMP bg handoff' }))
  assert.ok(view.find({ label: 'Claude >250KB Read guard' }))
  const codeView = view.find({ type: 'CodeView' })
  assert.ok(codeView)
  assert.equal(codeView.props.code, SAMPLE_CLAUDE_SNIPPET)

  // Toggle OMP bg handoff and Claude Read guard
  await view.toggle({ label: 'OMP bg handoff' })
  assert.deepEqual(calls.at(-1), {
    method: 'autoCompact.setOmpHandoff',
    input: { ompUseBackgroundHandoff: true }
  })

  await view.toggle({ label: 'Claude >250KB Read guard' })
  assert.deepEqual(calls.at(-1), {
    method: 'autoCompact.setClaudeGuardrails',
    input: { claudeIngressGuardrails: true }
  })

  // Copy button handles clipboard unavailability gracefully without errors or refusals
  await view.press({ type: 'Button', text: 'Copy' })
  assert.ok(view.find({ text: /CLAUDE\.md|snippet/i }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

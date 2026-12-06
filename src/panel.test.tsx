import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Snapshot } from './protocol'

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    settings: {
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
      notifyOnCompact: true
    },
    sessions: [
      {
        sessionId: 'sess-1',
        agent: 'claude',
        title: 'Refactor streaming parser',
        workspaceId: 'ws-1',
        model: 'claude-opus-5-5',
        contextTokens: 218000,
        contextWindow: null,
        effectiveThreshold: 200000,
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
        overThreshold: true
      },
      {
        sessionId: 'sess-2',
        agent: 'grok',
        title: 'Audit SQL queries',
        workspaceId: 'ws-2',
        model: 'grok-4.7',
        contextTokens: 184000,
        contextWindow: 256000,
        effectiveThreshold: 180000,
        cliffCapReason: 'Grok 4.7 200k 2x cliff',
        floorGuarded: false,
        ttlLowered: false,
        cacheStale: false,
        cacheTtlSeconds: 300,
        estimated: false,
        lastTurnAt: 1764350000000,
        compactCommand: '/compact',
        terminalId: 'term-2',
        state: 'waiting',
        inFocusedWorkspace: false,
        pending: true,
        compactionCount: 0,
        lastCompactedAt: null,
        overThreshold: true
      },
      {
        sessionId: 'sess-3',
        agent: 'hermes',
        title: 'Draft migration guide',
        workspaceId: 'ws-1',
        model: 'claude-sonnet-5-5',
        contextTokens: 162000,
        contextWindow: null,
        effectiveThreshold: 150000,
        cliffCapReason: null,
        floorGuarded: false,
        ttlLowered: true,
        cacheStale: true,
        cacheTtlSeconds: 300,
        estimated: true,
        lastTurnAt: 1764340000000,
        compactCommand: '/compress',
        terminalId: 'term-3',
        state: 'waiting',
        inFocusedWorkspace: true,
        pending: false,
        compactionCount: 0,
        lastCompactedAt: null,
        overThreshold: true
      }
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
        command: '/compact',
        trigger: 'auto',
        staleCache: true
      }
    ],
    totalCompactions: 1,
    pendingCount: 1,
    totalTokensTrimmed: 76000,
    lastError: 'Deferred Audit SQL queries (184k): workspace unfocused — will auto-compact when focused.',
    ...overrides
  }
}

test('renders v0.2.1 presets, TTL-aware controls, stale-cache badges, cliff caps, and pending status cleanly', async () => {
  let snap = makeSnapshot()
  let compactCalls = 0

  const host = mockHost({
    requests: {
      'autoCompact.snapshot': () => snap,
      'autoCompact.setEnabled': ({ enabled }) => {
        snap = { ...snap, settings: { ...snap.settings, enabled } }
        return snap
      },
      'autoCompact.setRespectModelCliffs': ({ respectModelCliffs }) => {
        snap = { ...snap, settings: { ...snap.settings, respectModelCliffs } }
        return snap
      },
      'autoCompact.setTtlAware': ({ ttlAwareCompaction }) => {
        snap = { ...snap, settings: { ...snap.settings, ttlAwareCompaction } }
        return snap
      },
      'autoCompact.setThreshold': ({ thresholdTokens }) => {
        snap = { ...snap, settings: { ...snap.settings, thresholdTokens } }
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
              trigger: 'manual'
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
  assert.ok(view.find({ text: 'Active · 200k' }))
  assert.ok(view.find({ text: '150k' }))
  assert.ok(view.find({ text: '200k' }))
  assert.ok(view.find({ text: '220k' }))
  assert.ok(view.find({ text: '250k' }))
  assert.equal(view.find({ text: '100k' }), null)
  assert.ok(view.find({ text: '1 compacted' }))
  assert.ok(view.find({ text: '1 pending focus' }))
  assert.ok(view.find({ text: '76k trimmed' }))
  assert.ok(view.find({ text: 'Pending' }))
  assert.ok(view.find({ text: 'Cap 180k' }))
  assert.ok(view.find({ text: 'Stale cache' }))
  assert.ok(view.findAll({ text: 'TTL 150k' }).length >= 2)
  assert.ok(view.find({ label: 'Refactor streaming parser' }))
  assert.ok(view.find({ text: '184k / 256k' }))
  assert.ok(view.find({ text: '~162k' }))
  assert.ok(view.find({ text: /\(stale cache\)/ }))

  await view.press({ text: '220k' })
  assert.ok(view.find({ text: 'Active · 220k' }))

  await view.toggle({ label: 'Respect model pricing cliffs' })
  assert.equal(snap.settings.respectModelCliffs, false)

  await view.toggle({ label: 'TTL-aware' })
  assert.equal(snap.settings.ttlAwareCompaction, false)

  await view.toggle({ label: 'Auto-compact idle sessions' })
  assert.ok(view.find({ text: 'Paused' }))

  const compactBtns = view.findAll({ text: 'Compact' })
  assert.ok(compactBtns.length >= 1)
  await view.press(compactBtns[0])
  assert.equal(compactCalls, 1)
  assert.ok(view.find({ text: 'Clear history' }))

  await view.press({ text: 'Clear history' })
  assert.ok(view.find({ label: 'No compactions yet' }))

  // Worker pushes an update directly.
  await view.post(
    'autoCompact.updated',
    makeSnapshot({ settings: { ...snap.settings, enabled: true, thresholdTokens: 200000 } })
  )
  assert.ok(view.find({ text: 'Active · 200k' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

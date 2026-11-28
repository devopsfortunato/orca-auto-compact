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
      notifyOnCompact: true
    },
    sessions: [
      {
        sessionId: 'sess-1',
        agent: 'claude',
        title: 'Refactor streaming parser',
        contextTokens: 218000,
        contextWindow: null,
        estimated: false,
        compactCommand: '/compact',
        terminalId: 'term-1',
        state: 'waiting',
        compactionCount: 0,
        lastCompactedAt: null,
        overThreshold: true
      },
      {
        sessionId: 'sess-2',
        agent: 'grok',
        title: 'Audit SQL queries',
        contextTokens: 164000,
        contextWindow: 256000,
        estimated: false,
        compactCommand: '/compact',
        terminalId: 'term-2',
        state: 'working',
        compactionCount: 0,
        lastCompactedAt: null,
        overThreshold: false
      },
      {
        sessionId: 'sess-3',
        agent: 'hermes',
        title: 'Draft migration guide',
        contextTokens: 92000,
        contextWindow: null,
        estimated: true,
        compactCommand: '/compress',
        terminalId: 'term-3',
        state: 'waiting',
        compactionCount: 0,
        lastCompactedAt: null,
        overThreshold: false
      }
    ],
    history: [],
    totalCompactions: 0,
    ...overrides
  }
}

test('renders multi-harness sessions, updates threshold, toggles enabled, and triggers manual compact', async () => {
  let snap = makeSnapshot()
  let compactCalls = 0

  const host = mockHost({
    requests: {
      'autoCompact.snapshot': () => snap,
      'autoCompact.setEnabled': ({ enabled }) => {
        snap = { ...snap, settings: { ...snap.settings, enabled } }
        return snap
      },
      'autoCompact.setThreshold': ({ thresholdTokens }) => {
        snap = { ...snap, settings: { ...snap.settings, thresholdTokens } }
        return snap
      },
      'autoCompact.checkNow': () => ({ compacted: 0, snapshot: snap }),
      'autoCompact.compactSession': ({ terminalId }) => {
        compactCalls += 1
        snap = {
          ...snap,
          totalCompactions: 1,
          history: [
            {
              at: 1764350000000,
              sessionId: 'sess-1',
              terminalId,
              agent: 'claude',
              title: 'Refactor streaming parser',
              tokens: 218000,
              command: '/compact',
              trigger: 'manual'
            }
          ]
        }
        return { sent: true, snapshot: snap }
      },
      'autoCompact.clearHistory': () => {
        snap = { ...snap, history: [] }
        return snap
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Active · 200k' }))
  assert.ok(view.find({ label: 'Refactor streaming parser' }))
  assert.ok(view.find({ text: '164k / 256k' }))
  assert.ok(view.find({ text: '~92k' }))

  await view.press({ text: '300k' })
  assert.ok(view.find({ text: 'Active · 300k' }))

  await view.toggle({ label: 'Auto-compact idle sessions' })
  assert.ok(view.find({ text: 'Paused' }))

  await view.press({ text: 'Compact' })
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

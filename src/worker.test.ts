import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  parseClaudeTail,
  parseCodexTail,
  parseGeminiSessionJson,
  parseGenericUsageTail,
  parseGrokSignals,
  parseOmpOrPiTail,
  parseOpenCodeTokens
} from './context_reader'
import * as main from './worker'

const ALL_CAPS = [
  'agent:read',
  'history:read',
  'terminal:send',
  'storage:own',
  'settings:own',
  'notifications:show'
] as const

function makeHost(opts: {
  sessions?: unknown[]
  agents?: unknown[]
  settings?: Record<string, unknown>
  storage?: Record<string, unknown>
} = {}) {
  return mockHost({
    capabilities: [...ALL_CAPS],
    settings: opts.settings,
    storage: opts.storage,
    results: {
      'agent.listSessions': { sessions: opts.sessions ?? [], truncated: false },
      'agents.list': { agents: opts.agents ?? [] },
      'terminal.sendText': { accepted: true },
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })
}

test('parses exact last-turn context tokens across all supported harness transcript formats', () => {
  // OMP / Pi JSONL
  const ompTail = [
    JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        usage: { output: 377, cacheRead: 152119, totalTokens: 153023 },
        contextSnapshot: { promptTokens: 152646 }
      }
    })
  ].join('\n')
  assert.equal(parseOmpOrPiTail(ompTail), 153023)

  const piTail = JSON.stringify({
    type: 'message',
    message: {
      role: 'assistant',
      usage: { input: 2000, cacheRead: 118000, cacheWrite: 500, output: 400 }
    }
  })
  assert.equal(parseOmpOrPiTail(piTail), 120900)

  // Codex JSONL (ignores cumulative total_token_usage, captures model_context_window)
  const codexTail = JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        model_context_window: 258400,
        total_token_usage: { total_tokens: 2581058 },
        last_token_usage: { input_tokens: 184563, output_tokens: 396, total_tokens: 184959 }
      }
    }
  })
  assert.deepEqual(parseCodexTail(codexTail), { contextTokens: 184959, contextWindow: 258400 })

  // Claude Code JSONL (skips trailing <synthetic> record)
  const claudeTail = [
    JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 1200,
          cache_creation_input_tokens: 8000,
          cache_read_input_tokens: 195000,
          output_tokens: 500
        }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      message: {
        model: '<synthetic>',
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    })
  ].join('\n')
  assert.equal(parseClaudeTail(claudeTail), 204700)

  // OpenCode v1 & v2 SQLite message JSON
  assert.equal(
    parseOpenCodeTokens(
      JSON.stringify({ tokens: { input: 275, output: 273, cache: { read: 180000, write: 0 } } })
    ),
    180548
  )
  assert.equal(
    parseOpenCodeTokens(JSON.stringify({ tokens: { total: 42243, input: 242, output: 145 } })),
    42243
  )

  // Grok signals.json
  assert.deepEqual(
    parseGrokSignals(JSON.stringify({ contextTokensUsed: 164200, contextWindowTokens: 256000 })),
    { contextTokens: 164200, contextWindow: 256000 }
  )

  // Gemini CLI session JSON
  assert.equal(
    parseGeminiSessionJson(
      JSON.stringify({
        messages: [
          { type: 'user', content: 'hi' },
          { type: 'gemini', tokens: { input: 140000, output: 1200, cached: 50000, total: 191200 } }
        ]
      })
    ),
    191200
  )
  assert.equal(
    parseGeminiSessionJson(
      JSON.stringify({
        messages: [{ role: 'model', usageMetadata: { promptTokenCount: 110000, candidatesTokenCount: 800 } }]
      })
    ),
    110800
  )

  // Generic JSONL usage tail (Qwen Code, Droid, Kimi)
  assert.equal(
    parseGenericUsageTail(JSON.stringify({ usage: { total_tokens: 212500 } })),
    212500
  )
  assert.equal(
    parseGenericUsageTail(
      JSON.stringify({ message: { usage: { input_tokens: 5000, cache_read_input_tokens: 199000, output_tokens: 600 } } })
    ),
    204600
  )
})

test('resolveCompactCommand maps Hermes/Gemini/Qwen to /compress in auto mode and honors custom overrides', () => {
  assert.equal(main.resolveCompactCommand('hermes', 'auto'), '/compress')
  assert.equal(main.resolveCompactCommand('gemini', 'auto'), '/compress')
  assert.equal(main.resolveCompactCommand('qwen-code', 'auto'), '/compress')
  assert.equal(main.resolveCompactCommand('claude', 'auto'), '/compact')
  assert.equal(main.resolveCompactCommand('codex', 'auto'), '/compact')
  assert.equal(main.resolveCompactCommand('omp', 'auto'), '/compact')
  assert.equal(main.resolveCompactCommand('pi', 'auto'), '/compact')
  assert.equal(main.resolveCompactCommand('grok', 'auto'), '/compact')
  assert.equal(main.resolveCompactCommand('hermes', '/compact keep summary'), '/compact keep summary')
})

test('auto-compacts all CLI harnesses by default, sends /compress to hermes, ignores cumulative totals and antigravity', async () => {
  const contextById: Record<string, { contextTokens: number; contextWindow?: number; estimated?: boolean }> = {
    'sess-under': { contextTokens: 153023 },
    'sess-claude': { contextTokens: 215000 },
    'sess-hermes': { contextTokens: 208000, estimated: true },
    'sess-ag': { contextTokens: 300000 }
  }
  main.setContextReader(async (agent, id) =>
    id in contextById ? { ...contextById[id], source: agent } : null
  )
  try {
    const host = makeHost({
      sessions: [
        {
          sessionId: 'sess-under',
          agent: 'omp',
          title: 'Long session under 200k context',
          workspaceId: 'ws-1',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 90,
          totalTokens: 9509077, // cumulative 9.5M, but live context is 153k
          running: true
        },
        {
          sessionId: 'sess-claude',
          agent: 'claude',
          title: 'Refactor streaming parser',
          workspaceId: 'ws-1',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 42,
          totalTokens: 4200000,
          running: true
        },
        {
          sessionId: 'sess-hermes',
          agent: 'hermes',
          title: 'Draft API migration',
          workspaceId: 'ws-1',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 30,
          totalTokens: 0,
          running: true
        },
        {
          sessionId: 'sess-ag',
          agent: 'antigravity',
          title: 'Native chat tab',
          workspaceId: 'ws-1',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 15,
          totalTokens: 300000,
          running: true
        }
      ],
      agents: [
        {
          terminalId: 'term-under',
          title: 'OMP',
          agent: 'omp',
          state: 'waiting',
          stateStartedAt: 2000,
          sessionId: 'sess-under'
        },
        {
          terminalId: 'term-claude',
          title: 'Claude Code',
          agent: 'claude',
          state: 'waiting',
          stateStartedAt: 2000,
          sessionId: 'sess-claude'
        },
        {
          terminalId: 'term-hermes',
          title: 'Hermes',
          agent: 'hermes',
          state: 'done',
          stateStartedAt: 2000,
          sessionId: 'sess-hermes'
        }
      ]
    })
    const worker = await mountWorker(main, { host })

    // 9.5M cumulative but only 153k live context -> must NOT compact.
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-u',
      terminalId: 'term-under',
      title: 'OMP',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-under'
    })
    assert.equal(host.callsOf('terminal.sendText').length, 0)

    // Antigravity must never be auto-compacted even if an event references it.
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-ag',
      terminalId: 'term-ag',
      title: 'Antigravity',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-ag'
    })
    assert.equal(host.callsOf('terminal.sendText').length, 0)

    // Claude at 215k -> sends /compact.
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-claude',
      title: 'Claude Code',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-claude'
    })
    // Hermes at ~208k -> sends /compress automatically.
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-h',
      terminalId: 'term-hermes',
      title: 'Hermes',
      state: 'done',
      receivedAt: 2050,
      sessionId: 'sess-hermes'
    })

    const sends = host.callsOf('terminal.sendText')
    assert.equal(sends.length, 2)
    assert.deepEqual(sends[0], { terminalId: 'term-claude', text: '/compact', enter: true })
    assert.deepEqual(sends[1], { terminalId: 'term-hermes', text: '/compress', enter: true })
    assert.equal(host.callsOf('notifications.show').length, 2)

    const snap = await worker.request('autoCompact.snapshot')
    assert.equal(snap.totalCompactions, 2)
    assert.equal(snap.history[0].command, '/compress')
    assert.equal(snap.history[1].command, '/compact')
    assert.equal(snap.sessions.some((s: { agent: string }) => s.agent === 'antigravity'), false)

    // Immediate repeat must be blocked by cooldown + delta guard.
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-claude',
      title: 'Claude Code',
      state: 'done',
      receivedAt: 2100,
      sessionId: 'sess-claude'
    })
    assert.equal(host.callsOf('terminal.sendText').length, 2)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.setContextReader(null)
  }
})

test('injects CLAUDE_CODE_AUTO_COMPACT_WINDOW on claude launch without overwriting existing env', async () => {
  const host = makeHost({ settings: { thresholdTokens: 200000, injectClaudeEnv: true, enabled: true } })
  const worker = await mountWorker(main, { host })

  const injected = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-1',
    command: 'claude',
    env: {}
  })
  assert.equal(injected.kind, 'continue')
  if (injected.kind === 'continue') {
    assert.equal(injected.event.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000')
  }

  const preserved = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-2',
    command: 'claude',
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '150000' }
  })
  assert.equal(preserved.kind, 'continue')
  if (preserved.kind === 'continue') {
    assert.equal(preserved.event.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '150000')
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('toggle command and shouldCompact anti-loop rules work', async () => {
  const host = makeHost()
  const worker = await mountWorker(main, { host })
  assert.equal(await worker.command('auto-compact.toggle'), 'Auto Compact paused')
  assert.equal((await worker.request('autoCompact.snapshot')).settings.enabled, false)

  assert.equal(await worker.command('auto-compact.toggle'), 'Auto Compact enabled (200k context tokens)')
  const settings = (await worker.request('autoCompact.snapshot')).settings
  const t0 = 1_000_000
  assert.equal(main.shouldCompact(null, undefined, settings, t0), false)
  assert.equal(main.shouldCompact(199999, undefined, settings, t0), false)
  assert.equal(main.shouldCompact(200000, undefined, settings, t0), true)
  assert.equal(
    main.shouldCompact(260000, { lastCompactedAt: t0 - 60_000, lastCompactedTokens: 200000, count: 1 }, settings, t0),
    false
  )
  assert.equal(
    main.shouldCompact(240000, { lastCompactedAt: t0 - 180_000, lastCompactedTokens: 200000, count: 1 }, settings, t0),
    false
  )
  assert.equal(
    main.shouldCompact(250000, { lastCompactedAt: t0 - 180_000, lastCompactedTokens: 200000, count: 1 }, settings, t0),
    true
  )
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import {
  parseClaudeReading,
  parseClaudeTail,
  parseCodexTail,
  parseGeminiReading,
  parseGeminiSessionJson,
  parseGenericUsageReading,
  parseGenericUsageTail,
  parseGrokSignals,
  parseOmpOrPiReading,
  parseOmpOrPiTail,
  parseOpenCodeMessage,
  parseOpenCodeTokens,
  querySqliteViaPython,
  readSessionContextTokens
} from './context_reader'
import * as main from './worker'

const ALL_CAPS = [
  'agent:read',
  'history:read',
  'workspace:read',
  'terminal:send',
  'storage:own',
  'settings:own',
  'notifications:show'
] as const

function makeHost(opts: {
  sessions?: unknown[]
  agents?: unknown[] | ((params: unknown) => unknown)
  workspaceContext?: unknown
  sendTextResult?: unknown
  settings?: Record<string, unknown>
  storage?: Record<string, unknown>
} = {}) {
  return mockHost({
    capabilities: [...ALL_CAPS],
    settings: opts.settings,
    storage: opts.storage,
    results: {
      'agent.listSessions': { sessions: opts.sessions ?? [], truncated: false },
      'agents.list': typeof opts.agents === 'function' ? opts.agents : { agents: opts.agents ?? [] },
      'workspace.readContext': opts.workspaceContext ?? null,
      'terminal.sendText': opts.sendTextResult ?? { accepted: true },
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })
}

test('parses exact last-turn context tokens, model, and timestamps across all harness formats', () => {
  // OMP / Pi JSONL
  const ompTail = [
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-04T08:02:42.709Z',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'qwen3.8-flash-next',
        timestamp: 1796371352028,
        usage: { output: 377, cacheRead: 152119, totalTokens: 153023 },
        contextSnapshot: { promptTokens: 152646, nonMessageTokens: 18593 }
      }
    })
  ].join('\n')
  assert.equal(parseOmpOrPiTail(ompTail), 153023)
  assert.deepEqual(parseOmpOrPiReading(ompTail), {
    contextTokens: 153023,
    baselineTokens: 18593,
    model: 'qwen3.8-flash-next',
    lastTurnAt: 1796371352028
  })

  const piTail = JSON.stringify({
    type: 'message',
    message: {
      role: 'assistant',
      usage: { input: 2000, cacheRead: 118000, cacheWrite: 500, output: 400 }
    }
  })
  assert.equal(parseOmpOrPiTail(piTail), 120900)

  // OMP cursor/* multi-call aggregation bug: MUST trust ONLY contextSnapshot.promptTokens
  // and NEVER fall back to cumulative usage.totalTokens.
  const ompCursorWithSnapshot = JSON.stringify({
    type: 'message',
    timestamp: '2026-11-30T12:46:24.256Z',
    message: {
      role: 'assistant',
      provider: 'cursor',
      model: 'grok-4.7-500k',
      usage: { input: 50711, output: 2699, cacheRead: 128384, totalTokens: 181794 },
      contextSnapshot: { promptTokens: 50286, nonMessageTokens: 5952 }
    }
  })
  assert.deepEqual(parseOmpOrPiReading(ompCursorWithSnapshot), {
    contextTokens: 50286,
    baselineTokens: 5952,
    model: 'grok-4.7-500k',
    lastTurnAt: Date.parse('2026-11-30T12:46:24.256Z')
  })

  const ompCursorWithoutSnapshot = JSON.stringify({
    type: 'message',
    timestamp: '2026-11-30T12:47:00.000Z',
    message: {
      role: 'assistant',
      provider: 'cursor',
      model: 'grok-4.7-500k',
      usage: { input: 200000, output: 15000, cacheRead: 1500000, totalTokens: 1715000 }
    }
  })
  assert.equal(parseOmpOrPiTail(ompCursorWithoutSnapshot), null)

  // Codex JSONL (ignores cumulative total_token_usage, captures model_context_window + turn_context model)
  const codexTail = [
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-12-05T14:27:16.356Z',
      payload: { model: 'gpt-6.2-sol' }
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-05T14:32:45.797Z',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 258400,
          total_token_usage: { total_tokens: 2581058 },
          last_token_usage: { input_tokens: 184563, output_tokens: 396, total_tokens: 184959 }
        }
      }
    })
  ].join('\n')
  assert.deepEqual(parseCodexTail(codexTail), {
    contextTokens: 184959,
    contextWindow: 258400,
    model: 'gpt-6.2-sol',
    lastTurnAt: Date.parse('2026-12-05T14:32:45.797Z')
  })

  // Claude Code JSONL (skips trailing <synthetic> record, captures model + timestamp)
  const claudeTail = [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-05T15:00:00.000Z',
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
  assert.deepEqual(parseClaudeReading(claudeTail), {
    contextTokens: 204700,
    model: 'claude-opus-5-5',
    lastTurnAt: Date.parse('2026-12-05T15:00:00.000Z')
  })

  // OpenCode v1 & v2 SQLite message JSON (includes reasoning + model object + error-only turn)
  assert.equal(
    parseOpenCodeTokens(
      JSON.stringify({ tokens: { input: 275, output: 273, cache: { read: 180000, write: 0 } } })
    ),
    180548
  )
  assert.deepEqual(
    parseOpenCodeMessage(
      JSON.stringify({
        time: { created: 1796504440242, completed: 1796504443426 },
        model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
        tokens: { input: 842, output: 203, reasoning: 6, cache: { read: 159872, write: 0 } }
      })
    ),
    {
      contextTokens: 160923,
      model: 'deepseek-v4.1-flash',
      lastTurnAt: 1796504443426
    }
  )
  assert.equal(
    parseOpenCodeTokens(JSON.stringify({ tokens: { total: 42243, input: 242, output: 145 } })),
    42243
  )
  assert.deepEqual(
    parseOpenCodeMessage(
      JSON.stringify({
        time: { created: 1796482942124, completed: 1796482943270 },
        model: { id: 'glm-5.3-flash', providerID: 'zai-coding-plan' },
        finish: 'error'
      })
    ),
    {
      contextTokens: null,
      model: 'glm-5.3-flash',
      lastTurnAt: 1796482943270
    }
  )

  // Grok signals.json
  assert.deepEqual(
    parseGrokSignals(
      JSON.stringify({
        contextTokensUsed: 164200,
        contextWindowTokens: 256000,
        primaryModelId: 'grok-4.7'
      })
    ),
    { contextTokens: 164200, contextWindow: 256000, model: 'grok-4.7' }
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
      JSON.stringify({
        message: { usage: { input_tokens: 5000, cache_read_input_tokens: 199000, output_tokens: 600 } }
      })
    ),
    204600
  )
})

test('reads OpenCode v2 WAL SQLite database for token-bearing and error-only sessions', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'auto-compact-oc-'))
  try {
    const ocDir = join(tempHome, '.local', 'share', 'opencode')
    mkdirSync(ocDir, { recursive: true })
    const dbPath = join(ocDir, 'opencode.db')

    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void
        prepare(sql: string): { run(...params: unknown[]): void }
        close(): void
      }
    }
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
      'ses_ok',
      JSON.stringify({ id: 'deepseek-v4.1-flash', providerID: 'opencode-go' }),
      1796504400000,
      1796504443426
    )
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'msg_1',
      'ses_ok',
      'assistant',
      5,
      1796504440242,
      1796504443426,
      JSON.stringify({
        time: { created: 1796504440242, completed: 1796504443426 },
        model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
        tokens: { input: 842, output: 203, reasoning: 6, cache: { read: 159872, write: 0 } }
      })
    )
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
      'ses_err',
      JSON.stringify({ id: 'glm-5.3-flash', providerID: 'zai-coding-plan' }),
      1796482940903,
      1796482943270
    )
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'msg_2',
      'ses_err',
      'assistant',
      5,
      1796482942124,
      1796482943270,
      JSON.stringify({
        time: { created: 1796482942124, completed: 1796482943270 },
        model: { id: 'glm-5.3-flash', providerID: 'zai-coding-plan' },
        finish: 'error'
      })
    )
    db.close()

    const okReading = await readSessionContextTokens('opencode2', 'ses_ok', 'local', tempHome)
    assert.deepEqual(okReading, {
      contextTokens: 160923,
      model: 'deepseek-v4.1-flash',
      lastTurnAt: 1796504443426,
      source: 'opencode2'
    })

    const errReading = await readSessionContextTokens('opencode2', 'ses_err', 'local', tempHome)
    assert.deepEqual(errReading, {
      contextTokens: null,
      model: 'glm-5.3-flash',
      lastTurnAt: 1796482943270,
      source: 'opencode2'
    })
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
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

test('injectCodexCompactFlag and extractLaunchModel handle quoting, -- delimiters, and existing config cleanly', () => {
  assert.equal(main.injectCodexCompactFlag('codex', 200000), 'codex -c model_auto_compact_token_limit=200000')
  assert.equal(
    main.injectCodexCompactFlag('"C:\\Program Files\\codex\\codex.exe" --model gpt-6.2-sol', 220000),
    '"C:\\Program Files\\codex\\codex.exe" --model gpt-6.2-sol -c model_auto_compact_token_limit=220000'
  )
  assert.equal(
    main.injectCodexCompactFlag('codex -- "fix the -- flag inside quotes"', 200000),
    'codex -c model_auto_compact_token_limit=200000 -- "fix the -- flag inside quotes"'
  )
  assert.equal(
    main.injectCodexCompactFlag('codex --model gpt-6.2-sol && echo done', 200000),
    'codex --model gpt-6.2-sol -c model_auto_compact_token_limit=200000 && echo done'
  )
  // Already configured -> untouched
  assert.equal(
    main.injectCodexCompactFlag('codex -c model_auto_compact_token_limit=150000 --model gpt-6.2-sol', 200000),
    'codex -c model_auto_compact_token_limit=150000 --model gpt-6.2-sol'
  )
  assert.equal(main.extractLaunchModel('codex --model gpt-6.2-sol'), 'gpt-6.2-sol')
  assert.equal(main.extractLaunchModel('claude -m "claude-haiku-5-5"'), 'claude-haiku-5-5')
  assert.equal(main.extractLaunchModel('codex -c model="gpt-6-astra"'), 'gpt-6-astra')
})

test('shouldCompact fixes post-compaction anti-loop bug, enforces model cliffs and prefix-safe floor guard', () => {
  const settings = {
    enabled: true,
    thresholdTokens: 200_000,
    deltaTokens: 50_000,
    cooldownSeconds: 120,
    compactCommand: 'auto',
    agents: '',
    injectClaudeEnv: true,
    injectCodexFlag: true,
    respectModelCliffs: true,
    ttlAwareCompaction: true,
    ttlThresholdTokens: 150_000,
    ttlMinutesOverride: 0,
    notifyOnCompact: true
  }
  const t0 = 1_000_000

  assert.equal(main.shouldCompact(null, undefined, settings, t0), false)
  assert.equal(main.shouldCompact(199_999, undefined, settings, t0), false)
  assert.equal(main.shouldCompact(200_000, undefined, settings, t0), true)

  // Anti-loop bug fix: compacted at 240k, only dropped to 210k -> 205k (never dipped below 200k).
  // Must NOT loop every 120s!
  const weakDropLedger: main.SessionLedger = {
    lastCompactedAt: t0 - 180_000,
    lastCompactedTokens: 240_000,
    count: 1,
    postCompactionMinTokens: 210_000,
    hasDippedBelowThreshold: false
  }
  assert.equal(main.shouldCompact(210_000, weakDropLedger, settings, t0), false)
  assert.equal(main.shouldCompact(205_000, weakDropLedger, settings, t0), false)
  assert.equal(main.shouldCompact(289_999, weakDropLedger, settings, t0), false)
  // Once it grows by >= deltaTokens (50k) above 240k (to 290k) and cooldown elapsed -> compact!
  assert.equal(main.shouldCompact(290_000, weakDropLedger, settings, t0), true)

  // Once context actually dipped below 200k (e.g. down to 92k) and later grew back to 200k -> compact!
  const dippedLedger: main.SessionLedger = {
    lastCompactedAt: t0 - 180_000,
    lastCompactedTokens: 240_000,
    count: 1,
    postCompactionMinTokens: 92_000,
    hasDippedBelowThreshold: true,
    observedFloorTokens: 92_000
  }
  assert.equal(main.shouldCompact(200_000, dippedLedger, settings, t0), true)
  // Cooldown still enforced even after dipping below threshold.
  assert.equal(
    main.shouldCompact(210_000, { ...dippedLedger, lastCompactedAt: t0 - 60_000 }, settings, t0),
    false
  )

  // Prefix-safe floor guard: heavy MCP session with 92k floor must NOT thrash when threshold is 100k.
  const lowThreshSettings = { ...settings, thresholdTokens: 100_000 }
  assert.equal(main.shouldCompact(105_000, dippedLedger, lowThreshSettings, t0), false)
  assert.equal(main.shouldCompact(121_999, dippedLedger, lowThreshSettings, t0), false)
  assert.equal(main.shouldCompact(122_000, dippedLedger, lowThreshSettings, t0), true)

  // Model pricing-cliff caps (when respectModelCliffs = true)
  const highThresh = { ...settings, thresholdTokens: 300_000 }
  assert.equal(main.shouldCompact(250_000, undefined, highThresh, t0, { model: 'gpt-6.2-sol' }), true)
  assert.equal(main.shouldCompact(249_999, undefined, highThresh, t0, { model: 'gpt-6.2-sol' }), false)
  assert.equal(main.shouldCompact(180_000, undefined, settings, t0, { model: 'grok-4.7' }), true)
  assert.equal(main.shouldCompact(179_999, undefined, settings, t0, { model: 'grok-4.7' }), false)
  assert.equal(main.shouldCompact(85_000, undefined, settings, t0, { model: 'claude-haiku-5-5' }), true)
  assert.equal(main.shouldCompact(250_000, undefined, highThresh, t0, { model: 'claude-opus-5-5' }), false)

  // With respectModelCliffs = false, cliff caps are disabled.
  const noCliff = { ...highThresh, respectModelCliffs: false }
  assert.equal(main.shouldCompact(260_000, undefined, noCliff, t0, { model: 'gpt-6.2-sol' }), false)
  assert.equal(main.shouldCompact(185_000, undefined, noCliff, t0, { model: 'grok-4.7' }), false)
})

test('resolves agents across background workspaces, queues unfocused compactions, flushes on workspace.changed, and backfills tokensAfter', async () => {
  const contextById: Record<string, { contextTokens: number; model?: string; contextWindow?: number }> = {
    'sess-bg': { contextTokens: 215_000, model: 'claude-opus-5-5' },
    'sess-grok': { contextTokens: 185_000, model: 'grok-4.7', contextWindow: 256_000 }
  }
  main.setContextReader(async (agent, id) =>
    id in contextById ? { ...contextById[id], source: agent } : null
  )
  try {
    const host = makeHost({
      workspaceContext: {
        workspaceId: 'ws-focused',
        branch: 'main',
        displayName: 'focused',
        terminals: [{ id: 'term-grok', title: 'Grok' }]
      },
      sessions: [
        {
          sessionId: 'sess-bg',
          agent: 'claude',
          title: 'Background Claude',
          workspaceId: 'ws-bg',
          hostId: 'local',
          branch: 'feat',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 40,
          totalTokens: 2_000_000,
          running: true
        },
        {
          sessionId: 'sess-grok',
          agent: 'grok',
          title: 'Focused Grok',
          workspaceId: 'ws-focused',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 18,
          totalTokens: 500_000,
          running: true
        }
      ],
      agents: (params: unknown) => {
        const wsId = (params as { workspaceId?: string } | undefined)?.workspaceId
        if (wsId === 'ws-bg') {
          return {
            agents: [
              {
                terminalId: 'term-bg',
                title: 'Claude Code',
                agent: 'claude',
                state: 'waiting',
                stateStartedAt: 2000,
                sessionId: 'sess-bg'
              }
            ]
          }
        }
        return {
          agents: [
            {
              terminalId: 'term-grok',
              title: 'Grok',
              agent: 'grok',
              state: 'waiting',
              stateStartedAt: 2000,
              sessionId: 'sess-grok'
            }
          ]
        }
      }
    })
    const worker = await mountWorker(main, { host })

    // Initial snapshot resolves BOTH focused and background workspace agents cleanly!
    const snap1 = await worker.request('autoCompact.snapshot')
    const bgSess = snap1.sessions.find((s) => s.sessionId === 'sess-bg')
    const grokSess = snap1.sessions.find((s) => s.sessionId === 'sess-grok')
    assert.ok(bgSess)
    assert.equal(bgSess.terminalId, 'term-bg')
    assert.equal(bgSess.state, 'waiting')
    assert.equal(bgSess.workspaceId, 'ws-bg')
    assert.equal(bgSess.model, 'claude-opus-5-5')
    assert.equal(bgSess.inFocusedWorkspace, false)

    assert.ok(grokSess)
    assert.equal(grokSess.effectiveThreshold, 180_000)
    assert.equal(grokSess.overThreshold, true)
    assert.ok(grokSess.cliffCapReason?.includes('Grok 4.7'))

    // checkNow compacts focused Grok (185k >= 180k cliff cap) AND queues unfocused Claude (ws-bg)!
    const check = await worker.request('autoCompact.checkNow')
    assert.equal(check.compacted, 1)
    assert.equal(check.pending, 1)
    assert.equal(host.callsOf('terminal.sendText').length, 1)
    assert.deepEqual(host.callsOf('terminal.sendText')[0], {
      terminalId: 'term-grok',
      text: '/compact',
      enter: true
    })
    assert.ok(check.snapshot.lastError?.includes('Deferred Background Claude'))
    assert.equal(check.snapshot.sessions.find((s) => s.sessionId === 'sess-bg')?.pending, true)

    // Now user focuses ws-bg -> workspace.changed auto-flushes the queued compaction!
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-bg',
        branch: 'feat',
        displayName: 'bg',
        terminals: [{ id: 'term-bg', title: 'Claude Code' }]
      }
    })
    assert.equal(host.callsOf('terminal.sendText').length, 2)
    assert.deepEqual(host.callsOf('terminal.sendText')[1], {
      terminalId: 'term-bg',
      text: '/compact',
      enter: true
    })

    // Simulate context dropping after compaction -> snapshot backfills tokensAfter & totalTokensTrimmed!
    contextById['sess-bg'].contextTokens = 92_000
    contextById['sess-grok'].contextTokens = 75_000
    const snap2 = await worker.request('autoCompact.snapshot')
    assert.equal(snap2.pendingCount, 0)
    assert.equal(snap2.lastError, null)
    assert.equal(snap2.totalCompactions, 2)
    assert.equal(snap2.totalTokensTrimmed, 215_000 - 92_000 + (185_000 - 75_000))
    const bgRec = snap2.history.find((r) => r.sessionId === 'sess-bg')
    assert.equal(bgRec?.tokensAfter, 92_000)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.setContextReader(null)
  }
})

test('queues pending compaction when terminal.sendText rejects, and skips non-PTY terminalIds gracefully', async () => {
  main.setContextReader(async (agent) => ({ contextTokens: 225_000, model: 'claude-opus-5-5', source: agent }))
  try {
    let allowSend = false
    const host = makeHost({
      sessions: [
        {
          sessionId: 'sess-1',
          agent: 'claude',
          title: 'Worktree Claude',
          workspaceId: 'ws-2',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 25,
          running: true,
          totalTokens: 500_000
        }
      ],
      agents: [
        {
          terminalId: 'term-2',
          title: 'Claude',
          agent: 'claude',
          state: 'waiting',
          stateStartedAt: 2000,
          sessionId: 'sess-1'
        }
      ],
      sendTextResult: () => {
        if (!allowSend) throw hostError('action_failed', 'terminal is not in the focused workspace')
        return { accepted: true }
      }
    })
    const worker = await mountWorker(main, { host })

    // Non-PTY structured chat pane ID and raw `repo::worktree@@chatId` pane ID are skipped cleanly.
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-2',
      paneKey: 'pane-chat',
      terminalId: 'structured-agent-session-abc123',
      title: 'Chat Pane',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-1'
    })
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-2',
      paneKey: 'pane-chat-2',
      terminalId: 'repo-id::C:/worktree@@chat1234',
      title: 'Legacy Chat Pane',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-1'
    })
    assert.equal(host.callsOf('terminal.sendText').length, 0)
    assert.equal((await worker.request('autoCompact.snapshot')).pendingCount, 0)

    // Real terminalId whose sendText rejects -> queued as pending!
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-2',
      paneKey: 'pane-2',
      terminalId: 'term-2',
      title: 'Worktree Claude',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-1'
    })
    assert.equal(host.callsOf('terminal.sendText').length, 1)
    assert.equal((await worker.request('autoCompact.snapshot')).pendingCount, 1)

    // Once workspace focuses and sendText succeeds -> auto-flushed!
    allowSend = true
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-2',
        branch: 'main',
        displayName: 'ws-2',
        terminals: [{ id: 'term-2', title: 'Claude' }]
      }
    })
    assert.equal(host.callsOf('terminal.sendText').length, 2)
    assert.equal((await worker.request('autoCompact.snapshot')).pendingCount, 0)
    assert.equal((await worker.request('autoCompact.snapshot')).totalCompactions, 1)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.setContextReader(null)
  }
})

test('agent.launch.before primes settings on startup without race and injects Claude env & Codex flag with cliff caps', async () => {
  const host = makeHost({
    settings: {
      enabled: true,
      thresholdTokens: 220_000,
      injectClaudeEnv: true,
      injectCodexFlag: true,
      respectModelCliffs: true
    }
  })
  const worker = await mountWorker(main, { host })

  // Fire IMMEDIATELY after mountWorker -> must observe persisted 220000 (no startup race to 200000 default!).
  const claudeInjected = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-1',
    command: 'claude',
    env: {}
  })
  assert.equal(claudeInjected.kind, 'continue')
  if (claudeInjected.kind === 'continue') {
    assert.equal(claudeInjected.event.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '220000')
  }

  // Claude Haiku 5.5 respects 85k 5x cliff!
  const haikuInjected = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-h',
    command: 'claude --model claude-haiku-5-5',
    env: {}
  })
  assert.equal(haikuInjected.kind, 'continue')
  if (haikuInjected.kind === 'continue') {
    assert.equal(haikuInjected.event.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '85000')
  }

  // Existing CLAUDE_CODE_AUTO_COMPACT_WINDOW is preserved.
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

  // Codex receives native -c model_auto_compact_token_limit=220000
  const codexInjected = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-3',
    command: 'codex --model gpt-6.2-sol',
    env: {}
  })
  assert.equal(codexInjected.kind, 'continue')
  if (codexInjected.kind === 'continue') {
    assert.equal(
      codexInjected.event.command,
      'codex --model gpt-6.2-sol -c model_auto_compact_token_limit=220000'
    )
  }

  // Raising threshold to 300k updates cachedSettings synchronously AND still caps Codex GPT-6 at 250k!
  await worker.request('autoCompact.setThreshold', { thresholdTokens: 300_000 })
  const codexCliffed = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-4',
    command: 'codex --model gpt-6.2-sol',
    env: {}
  })
  assert.equal(codexCliffed.kind, 'continue')
  if (codexCliffed.kind === 'continue') {
    assert.equal(
      codexCliffed.event.command,
      'codex --model gpt-6.2-sol -c model_auto_compact_token_limit=250000'
    )
  }

  // Existing Codex model_auto_compact_token_limit is never duplicated.
  const codexPreserved = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-5',
    command: 'codex -c model_auto_compact_token_limit=180000',
    env: {}
  })
  assert.equal(codexPreserved.kind, 'continue')
  if (codexPreserved.kind === 'continue') {
    assert.equal(codexPreserved.event.command, 'codex -c model_auto_compact_token_limit=180000')
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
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
          totalTokens: 9509077,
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

    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-claude',
      title: 'Claude Code',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-claude'
    })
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
    assert.equal(snap.sessions.some((s) => s.agent === 'antigravity'), false)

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

test('toggle command switches enabled state and updates cachedSettings', async () => {
  const host = makeHost()
  const worker = await mountWorker(main, { host })
  assert.equal(await worker.command('auto-compact.toggle'), 'Auto Compact paused')
  assert.equal((await worker.request('autoCompact.snapshot')).settings.enabled, false)

  // While paused, agent.launch.before does not modify launches.
  const pausedLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-1',
    command: 'codex',
    env: {}
  })
  assert.equal(pausedLaunch.kind, 'continue')
  if (pausedLaunch.kind === 'continue') {
    assert.equal(pausedLaunch.event.command, 'codex')
  }

  assert.equal(await worker.command('auto-compact.toggle'), 'Auto Compact enabled (200k context tokens)')
  assert.equal((await worker.request('autoCompact.snapshot')).settings.enabled, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('injectCodexCompactFlag safely handles codex-named directories, shell wrappers, and trailing &', () => {
  // Never match `codex` inside a directory/argument of another command (`cd`).
  assert.equal(
    main.injectCodexCompactFlag('cd C:/workspace/codex-repo && codex --model gpt-6.2-sol', 200000),
    'cd C:/workspace/codex-repo && codex --model gpt-6.2-sol -c model_auto_compact_token_limit=200000'
  )
  // PowerShell / cmd / bash wrappers inject cleanly INSIDE the quoted command string.
  assert.equal(
    main.injectCodexCompactFlag('powershell.exe -NoLogo -Command "codex --model gpt-6.2-sol"', 200000),
    'powershell.exe -NoLogo -Command "codex --model gpt-6.2-sol -c model_auto_compact_token_limit=200000"'
  )
  assert.equal(
    main.injectCodexCompactFlag('cmd /c "codex --model gpt-6.2-sol"', 200000),
    'cmd /c "codex --model gpt-6.2-sol -c model_auto_compact_token_limit=200000"'
  )
  assert.equal(
    main.injectCodexCompactFlag("bash -lc 'cd /tmp/codex-repo && codex --model gpt-6.2-sol'", 200000),
    "bash -lc 'cd /tmp/codex-repo && codex --model gpt-6.2-sol -c model_auto_compact_token_limit=200000'"
  )
  // Trailing background `&` stays after the injected flag.
  assert.equal(
    main.injectCodexCompactFlag('codex --model gpt-6.2-sol &', 200000),
    'codex --model gpt-6.2-sol -c model_auto_compact_token_limit=200000 &'
  )
  // Leading PowerShell call operator `&` is preserved, not treated as a separator.
  assert.equal(
    main.injectCodexCompactFlag('& "C:\\Program Files\\codex\\codex.exe" --model gpt-6.2-sol', 200000),
    '& "C:\\Program Files\\codex\\codex.exe" --model gpt-6.2-sol -c model_auto_compact_token_limit=200000'
  )
  // Ambiguous / encoded wrappers without a clear codex executable are skipped unchanged (never corrupted).
  assert.equal(
    main.injectCodexCompactFlag('powershell.exe -NoLogo -EncodedCommand ZQBjAGgAbwA=', 200000),
    'powershell.exe -NoLogo -EncodedCommand ZQBjAGgAbwA='
  )
  // Model extraction also unwraps shell wrappers and chained commands.
  assert.equal(
    main.extractLaunchModel('powershell.exe -NoLogo -Command "codex --model gpt-6.2-sol"'),
    'gpt-6.2-sol'
  )
  assert.equal(
    main.extractLaunchModel('cd C:/workspace/codex-repo && codex --model gpt-6.2-sol'),
    'gpt-6.2-sol'
  )
})

test('prevents observedFloorTokens poisoning above Grok 180k cliff and blocks deltaTokens=0 loops', () => {
  const settings = {
    enabled: true,
    thresholdTokens: 200_000,
    deltaTokens: 50_000,
    cooldownSeconds: 120,
    compactCommand: 'auto',
    agents: '',
    injectClaudeEnv: true,
    injectCodexFlag: true,
    respectModelCliffs: true,
    ttlAwareCompaction: true,
    ttlThresholdTokens: 150_000,
    ttlMinutesOverride: 0,
    notifyOnCompact: true
  }
  const t0 = 10_000_000
  const state = {
    bySession: {
      'sess-grok': {
        lastCompactedAt: t0,
        lastCompactedTokens: 182_000,
        count: 1,
        postCompactionMinTokens: null,
        hasDippedBelowThreshold: false,
        observedFloorTokens: null
      }
    },
    history: [],
    totalCompactions: 1,
    totalTokensTrimmed: 0,
    pending: {},
    lastError: null
  }

  // Grok 4.7 compacted at 182k, dropped to 90k (unobserved while busy), then went idle at 175k.
  // 175k MUST mark hasDippedBelowThreshold=true WITHOUT poisoning observedFloorTokens to 175k!
  main.observeSessionContext(state, {
    sessionId: 'sess-grok',
    contextTokens: 175_000,
    effectiveThreshold: 180_000,
    baseThreshold: 180_000,
    now: t0 + 180_000
  })
  assert.equal(state.bySession['sess-grok'].hasDippedBelowThreshold, true)
  assert.equal(state.bySession['sess-grok'].observedFloorTokens, null)
  const eff = main.resolveEffectiveThreshold(
    settings,
    'grok-4.7',
    main.resolveObservedFloor(state.bySession['sess-grok'])
  )
  assert.equal(eff.effectiveThreshold, 180_000)
  assert.equal(
    main.shouldCompact(182_000, state.bySession['sess-grok'], settings, t0 + 200_000, { model: 'grok-4.7' }),
    true
  )

  // Even if observedFloorTokens were 165k on Grok 4.7, hard cliff cap prevents raising effectiveThreshold > 180k.
  const capped = main.resolveEffectiveThreshold(settings, 'grok-4.7', 165_000)
  assert.equal(capped.effectiveThreshold, 180_000)

  // deltaTokens === 0 must NOT infinite-loop when context never dipped below threshold.
  const zeroDeltaSettings = { ...settings, deltaTokens: 0 }
  const flatLedger: main.SessionLedger = {
    lastCompactedAt: t0 - 300_000,
    lastCompactedTokens: 240_000,
    count: 1,
    hasDippedBelowThreshold: false
  }
  assert.equal(main.shouldCompact(240_000, flatLedger, zeroDeltaSettings, t0), false)
  assert.equal(main.shouldCompact(260_000, flatLedger, zeroDeltaSettings, t0), false)
  // Once it genuinely dipped below threshold and returned, deltaTokens === 0 still compacts cleanly.
  assert.equal(
    main.shouldCompact(200_000, { ...flatLedger, hasDippedBelowThreshold: true }, zeroDeltaSettings, t0),
    true
  )
})

test('preserves compactions across multi-item pending flush and prevents duplicate sends on overlapping workspace.changed', async () => {
  const contextById: Record<string, { contextTokens: number; model?: string }> = {
    'sess-1': { contextTokens: 225_000, model: 'claude-opus-5-5' },
    'sess-2': { contextTokens: 90_000, model: 'claude-opus-5-5' }
  }
  main.setContextReader(async (agent, id) =>
    id in contextById ? { ...contextById[id], source: agent } : null
  )
  try {
    const host = makeHost({
      workspaceContext: {
        workspaceId: 'ws-other',
        branch: 'main',
        displayName: 'other',
        terminals: []
      },
      storage: {
        autoCompactState: {
          bySession: {},
          history: [],
          totalCompactions: 0,
          totalTokensTrimmed: 0,
          pending: {
            'sess-1': {
              sessionId: 'sess-1',
              terminalId: 'term-1',
              workspaceId: 'ws-target',
              agent: 'claude',
              title: 'Session One',
              model: 'claude-opus-5-5',
              tokens: 225_000,
              queuedAt: 1000,
              reason: 'Deferred Session One'
            },
            'sess-2': {
              sessionId: 'sess-2',
              terminalId: 'term-2',
              workspaceId: 'ws-target',
              agent: 'claude',
              title: 'Session Two (now dropped below threshold)',
              model: 'claude-opus-5-5',
              tokens: 210_000,
              queuedAt: 1000,
              reason: 'Deferred Session Two'
            }
          },
          lastError: 'Deferred Session One'
        }
      },
      sessions: [
        {
          sessionId: 'sess-1',
          agent: 'claude',
          title: 'Session One',
          workspaceId: 'ws-target',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 30,
          totalTokens: 900_000,
          running: true
        },
        {
          sessionId: 'sess-2',
          agent: 'claude',
          title: 'Session Two',
          workspaceId: 'ws-target',
          hostId: 'local',
          branch: 'main',
          createdAt: 1000,
          updatedAt: 2000,
          messageCount: 30,
          totalTokens: 400_000,
          running: true
        }
      ],
      agents: [
        {
          terminalId: 'term-1',
          title: 'Claude 1',
          agent: 'claude',
          state: 'waiting',
          stateStartedAt: 2000,
          sessionId: 'sess-1'
        },
        {
          terminalId: 'term-2',
          title: 'Claude 2',
          agent: 'claude',
          state: 'waiting',
          stateStartedAt: 2000,
          sessionId: 'sess-2'
        }
      ]
    })
    const worker = await mountWorker(main, { host })

    // Fire TWO overlapping workspace.changed events concurrently!
    // Iteration 1 compacts sess-1, iteration 2 prunes sess-2 (below threshold).
    // Must send /compact to term-1 EXACTLY ONCE and preserve totalCompactions=1, history, and empty pending!
    const focusPayload = {
      context: {
        workspaceId: 'ws-target',
        branch: 'main',
        displayName: 'target',
        terminals: [
          { id: 'term-1', title: 'Claude 1' },
          { id: 'term-2', title: 'Claude 2' }
        ]
      }
    }
    await Promise.all([
      worker.emit('workspace.changed', focusPayload),
      worker.emit('workspace.changed', focusPayload)
    ])

    assert.equal(host.callsOf('terminal.sendText').length, 1)
    assert.deepEqual(host.callsOf('terminal.sendText')[0], {
      terminalId: 'term-1',
      text: '/compact',
      enter: true
    })
    const snap = await worker.request('autoCompact.snapshot')
    assert.equal(snap.totalCompactions, 1)
    assert.equal(snap.history.length, 1)
    assert.equal(snap.history[0].sessionId, 'sess-1')
    assert.equal(snap.pendingCount, 0)
    assert.equal(snap.lastError, null)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.setContextReader(null)
  }
})

test('agent.status.changed prefers workspaceListId over legacy workspaceId and falls back to unscoped listSessions', async () => {
  main.setContextReader(async (agent) => ({ contextTokens: 215_000, model: 'claude-opus-5-5', source: agent }))
  try {
    const sessCanonical = {
      sessionId: 'sess-wslist',
      agent: 'claude',
      title: 'Canonical WS Session',
      workspaceId: 'identity:wt2:local:abc',
      hostId: 'local',
      branch: 'main',
      createdAt: 1000,
      updatedAt: 2000,
      messageCount: 25,
      totalTokens: 800_000,
      running: true
    }
    const sessFallback = {
      sessionId: 'sess-unscoped',
      agent: 'claude',
      title: 'Fallback Unscoped Session',
      workspaceId: 'identity:wt2:local:other',
      hostId: 'local',
      branch: 'main',
      createdAt: 1000,
      updatedAt: 2000,
      messageCount: 25,
      totalTokens: 800_000,
      running: true
    }
    const host = mockHost({
      capabilities: [...ALL_CAPS],
      results: {
        'agent.listSessions': (params: unknown) => {
          const ws = (params as { workspaceId?: string } | undefined)?.workspaceId
          if (ws === 'identity:wt2:local:abc') return { sessions: [sessCanonical], truncated: false }
          if (ws) return { sessions: [], truncated: false }
          return { sessions: [sessCanonical, sessFallback], truncated: false }
        },
        'agents.list': { agents: [] },
        'workspace.readContext': null,
        'terminal.sendText': { accepted: true },
        'notifications.show': { delivered: true },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(main, { host })

    // Legacy workspaceId + canonical workspaceListId -> prefers workspaceListId!
    await worker.emit('agent.status.changed', {
      workspaceId: 'legacy-repo-uuid::C:/repo',
      workspaceListId: 'identity:wt2:local:abc',
      paneKey: 'pane-1',
      terminalId: 'term-canon',
      title: 'Claude',
      state: 'waiting',
      receivedAt: 2000,
      sessionId: 'sess-wslist'
    })
    // Scoped list returns empty -> falls back to unscoped agent.listSessions!
    await worker.emit('agent.status.changed', {
      workspaceId: 'legacy-unknown::C:/other',
      paneKey: 'pane-2',
      terminalId: 'term-fallback',
      title: 'Claude',
      state: 'waiting',
      receivedAt: 2050,
      sessionId: 'sess-unscoped'
    })

    const sends = host.callsOf('terminal.sendText')
    assert.equal(sends.length, 2)
    assert.deepEqual(sends[0], { terminalId: 'term-canon', text: '/compact', enter: true })
    assert.deepEqual(sends[1], { terminalId: 'term-fallback', text: '/compact', enter: true })
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.setContextReader(null)
  }
})

test('Python SQLite fallback handles paths with # using properly encoded file URI', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'auto-compact#uri-'))
  try {
    const dbPath = join(tempRoot, 'test#db.sqlite')
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void
        prepare(sql: string): { run(...params: unknown[]): void }
        close(): void
      }
    }
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec('CREATE TABLE items (id TEXT, val INTEGER);')
    db.prepare('INSERT INTO items VALUES (?, ?)').run('k1', 42)
    db.close()

    const rows = querySqliteViaPython(dbPath, 'SELECT id, val FROM items WHERE id = ?', ['k1'])
    if (rows !== null) {
      assert.deepEqual(rows, [{ id: 'k1', val: 42 }])
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('detects Claude 1h vs 5m cache TTL from usage.cache_creation and extracts lastTurnAt across harnesses', () => {
  // Claude 1h cache creation
  const claude1h = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-06T08:00:00.000Z',
    message: {
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 8000,
        cache_read_input_tokens: 155000,
        output_tokens: 400,
        cache_creation: {
          ephemeral_5m_input_tokens: 0,
          ephemeral_1h_input_tokens: 8000
        }
      }
    }
  })
  assert.deepEqual(parseClaudeReading(claude1h), {
    contextTokens: 164400,
    model: 'claude-opus-5-5',
    lastTurnAt: Date.parse('2026-12-06T08:00:00.000Z'),
    cacheTtlSeconds: 3600
  })

  // Claude 5m cache creation
  const claude5m = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-06T08:05:00.000Z',
    message: {
      model: 'claude-sonnet-5-5',
      usage: {
        input_tokens: 800,
        cache_creation_input_tokens: 4000,
        cache_read_input_tokens: 150000,
        output_tokens: 300,
        cache_creation: {
          ephemeral_5m_input_tokens: 4000,
          ephemeral_1h_input_tokens: 0
        }
      }
    }
  })
  assert.deepEqual(parseClaudeReading(claude5m), {
    contextTokens: 155100,
    model: 'claude-sonnet-5-5',
    lastTurnAt: Date.parse('2026-12-06T08:05:00.000Z'),
    cacheTtlSeconds: 300
  })

  // Pure cache hit following an earlier 1h cache_creation turn preserves 3600s TTL
  const claude1hThenPureHit = [
    claude1h,
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-06T08:02:00.000Z',
      message: {
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 500,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 164000,
          output_tokens: 200,
          cache_creation: {
            ephemeral_5m_input_tokens: 0,
            ephemeral_1h_input_tokens: 0
          }
        }
      }
    })
  ].join('\n')
  assert.deepEqual(parseClaudeReading(claude1hThenPureHit), {
    contextTokens: 164700,
    model: 'claude-opus-5-5',
    lastTurnAt: Date.parse('2026-12-06T08:02:00.000Z'),
    cacheTtlSeconds: 3600
  })

  // Zero/absent cache_creation omits cacheTtlSeconds so worker applies provider default
  const claudeNoTtl = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-06T08:10:00.000Z',
    message: {
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: 500,
        cache_read_input_tokens: 150000,
        output_tokens: 200,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }
      }
    }
  })
  const parsedNoTtl = parseClaudeReading(claudeNoTtl)
  assert.ok(parsedNoTtl)
  assert.equal('cacheTtlSeconds' in parsedNoTtl, false)

  // Gemini top-level lastUpdated fallback and generic JSONL timestamps
  const geminiWithTs = parseGeminiReading(
    JSON.stringify({
      model: 'gemini-3-pro',
      lastUpdated: '2026-12-06T08:15:00.000Z',
      messages: [{ type: 'gemini', tokens: { total: 162000 } }]
    })
  )
  assert.deepEqual(geminiWithTs, {
    contextTokens: 162000,
    model: 'gemini-3-pro',
    lastTurnAt: Date.parse('2026-12-06T08:15:00.000Z')
  })

  const genericWithTs = parseGenericUsageReading(
    JSON.stringify({
      createdAt: '2026-12-06T08:20:00.000Z',
      model: 'kimi-k2',
      usage: { total_tokens: 171000 }
    })
  )
  assert.deepEqual(genericWithTs, {
    contextTokens: 171000,
    model: 'kimi-k2',
    lastTurnAt: Date.parse('2026-12-06T08:20:00.000Z')
  })

  const grokWithTs = parseGrokSignals(
    JSON.stringify({
      contextTokensUsed: 164200,
      contextWindowTokens: 256000,
      primaryModelId: 'grok-4.7',
      updatedAt: '2026-12-06T08:25:00.000Z'
    })
  )
  assert.deepEqual(grokWithTs, {
    contextTokens: 164200,
    contextWindow: 256000,
    model: 'grok-4.7',
    lastTurnAt: Date.parse('2026-12-06T08:25:00.000Z')
  })
})

test('resolveCacheTtlMs, isCacheExpired, and TTL-aware threshold guards work deterministically', () => {
  // resolveCacheTtlMs precedence: override > reading.cacheTtlSeconds > 5m default
  assert.equal(main.resolveCacheTtlMs('claude', { cacheTtlSeconds: 3600 }, { ttlMinutesOverride: 15 }), 900_000)
  assert.equal(main.resolveCacheTtlMs('claude', { cacheTtlSeconds: 3600 }, { ttlMinutesOverride: 0 }), 3_600_000)
  assert.equal(main.resolveCacheTtlMs('claude', { cacheTtlSeconds: 300 }, { ttlMinutesOverride: 0 }), 300_000)
  assert.equal(main.resolveCacheTtlMs('codex', {}, { ttlMinutesOverride: 0 }), 300_000)
  assert.equal(main.resolveCacheTtlMs('opencode2', null, { ttlMinutesOverride: 0 }), 300_000)

  // isCacheExpired exact boundary checks
  const now = 10_000_000
  assert.equal(main.isCacheExpired(null, 300_000, now), false)
  assert.equal(main.isCacheExpired(0, 300_000, now), false)
  assert.equal(main.isCacheExpired(-10, 300_000, now), false)
  assert.equal(main.isCacheExpired(now - 299_999, 300_000, now), false)
  assert.equal(main.isCacheExpired(now - 300_000, 300_000, now), true)
  assert.equal(main.isCacheExpired(now - 600_000, 300_000, now), true)
  assert.equal(main.isCacheExpired(now - 600_000, 3_600_000, now), false)
  assert.equal(main.isCacheExpired(now - 3_600_000, 3_600_000, now), true)

  const settings = {
    enabled: true,
    thresholdTokens: 200_000,
    deltaTokens: 50_000,
    cooldownSeconds: 120,
    compactCommand: 'auto',
    agents: '',
    injectClaudeEnv: true,
    injectCodexFlag: true,
    respectModelCliffs: true,
    ttlAwareCompaction: true,
    ttlThresholdTokens: 150_000,
    ttlMinutesOverride: 0,
    notifyOnCompact: true
  }

  // Fresh cache stays at 200k; stale cache lowers to 150k
  const fresh = main.resolveEffectiveThreshold(settings, 'claude-opus-5-5', null, false)
  assert.equal(fresh.effectiveThreshold, 200_000)
  assert.equal(fresh.ttlLowered, false)

  const stale = main.resolveEffectiveThreshold(settings, 'claude-opus-5-5', null, true)
  assert.equal(stale.effectiveThreshold, 150_000)
  assert.equal(stale.ttlLowered, true)

  // ttlAwareCompaction: false opt-out keeps 200k even when cacheExpired is true
  const optOut = main.resolveEffectiveThreshold(
    { ...settings, ttlAwareCompaction: false },
    'claude-opus-5-5',
    null,
    true
  )
  assert.equal(optOut.effectiveThreshold, 200_000)
  assert.equal(optOut.ttlLowered, false)
  assert.equal(
    main.shouldCompact(165_000, undefined, { ...settings, ttlAwareCompaction: false }, now, {
      model: 'claude-opus-5-5',
      cacheExpired: true
    }),
    false
  )

  // Prefix-safe floor guard (30k headroom) STILL protects heavy MCP sessions when stale!
  const heavyStale = main.resolveEffectiveThreshold(settings, 'claude-opus-5-5', 135_000, true)
  assert.equal(heavyStale.effectiveThreshold, 165_000)
  assert.equal(heavyStale.floorGuarded, true)
  assert.equal(heavyStale.ttlLowered, true)
  const heavyLedger: main.SessionLedger = {
    lastCompactedAt: 0,
    lastCompactedTokens: 0,
    count: 0,
    observedFloorTokens: 135_000
  }
  assert.equal(
    main.shouldCompact(160_000, heavyLedger, settings, now, { model: 'claude-opus-5-5', cacheExpired: true }),
    false
  )
  assert.equal(
    main.shouldCompact(165_000, heavyLedger, settings, now, { model: 'claude-opus-5-5', cacheExpired: true }),
    true
  )

  // Hard model pricing cliff cap still caps both TTL and floor guard when stale!
  const haikuStale = main.resolveEffectiveThreshold(settings, 'claude-haiku-5-5', null, true)
  assert.equal(haikuStale.effectiveThreshold, 85_000)
  assert.equal(haikuStale.ttlLowered, false)
  const grokHeavyStale = main.resolveEffectiveThreshold(settings, 'grok-4.7', 165_000, true)
  assert.equal(grokHeavyStale.effectiveThreshold, 180_000)
  assert.equal(grokHeavyStale.floorGuarded, true)
  const grokNormalStale = main.resolveEffectiveThreshold(settings, 'grok-4.7', null, true)
  assert.equal(grokNormalStale.effectiveThreshold, 150_000)
  assert.equal(grokNormalStale.ttlLowered, true)

  // Anti-loop on already-compacted stale session:
  // 1) Compacted at 165k (stale), context stayed 165k -> MUST NOT re-trigger even after cooldown!
  const alreadyStaleLedger: main.SessionLedger = {
    lastCompactedAt: now - 600_000,
    lastCompactedTokens: 165_000,
    count: 1,
    postCompactionMinTokens: null,
    hasDippedBelowThreshold: false
  }
  assert.equal(
    main.shouldCompact(165_000, alreadyStaleLedger, settings, now, { cacheExpired: true }),
    false
  )
  assert.equal(
    main.shouldCompact(165_000, alreadyStaleLedger, { ...settings, deltaTokens: 0 }, now, { cacheExpired: true }),
    false
  )
  // 2) Compacted at 200k, dropped only to 155k (dipped below 200k fresh threshold, NOT below 150k stale threshold).
  // Once cache expires (150k), MUST NOT infinite-loop at 155k!
  const weakDropStaleLedger: main.SessionLedger = {
    lastCompactedAt: now - 600_000,
    lastCompactedTokens: 200_000,
    count: 1,
    postCompactionMinTokens: 155_000,
    hasDippedBelowThreshold: true
  }
  assert.equal(
    main.shouldCompact(155_000, weakDropStaleLedger, settings, now, { cacheExpired: true }),
    false
  )
  // 3) Compacted at 200k, genuinely dropped to 92k (< 150k), later climbed to 165k and cache expired -> compacts!
  const genuineDropStaleLedger: main.SessionLedger = {
    lastCompactedAt: now - 600_000,
    lastCompactedTokens: 200_000,
    count: 1,
    postCompactionMinTokens: 92_000,
    hasDippedBelowThreshold: true,
    observedFloorTokens: 92_000
  }
  assert.equal(
    main.shouldCompact(165_000, genuineDropStaleLedger, settings, now, { cacheExpired: true }),
    true
  )
})

test('TTL-aware compaction fires immediately on workspace.changed focus for stale sessions, respects 1h warm cache, prevents loops, and honors opt-out', async () => {
  const now = Date.now()
  const readingsById: Record<
    string,
    { contextTokens: number; model: string; lastTurnAt: number; cacheTtlSeconds?: number }
  > = {
    // 10m idle on 5m cache -> STALE, 168k >= 150k TTL threshold!
    'sess-stale': {
      contextTokens: 168_000,
      model: 'claude-sonnet-5-5',
      lastTurnAt: now - 10 * 60_000,
      cacheTtlSeconds: 300
    },
    // 10m idle on 1h cache -> STILL WARM, 175k < 200k normal threshold!
    'sess-warm-1h': {
      contextTokens: 175_000,
      model: 'claude-opus-5-5',
      lastTurnAt: now - 10 * 60_000,
      cacheTtlSeconds: 3600
    }
  }
  main.setContextReader(async (agent, id) =>
    id in readingsById ? { ...readingsById[id], source: agent } : null
  )

  try {
    const host = makeHost({
      workspaceContext: {
        workspaceId: 'ws-other',
        branch: 'main',
        displayName: 'other',
        terminals: []
      },
      sessions: [
        {
          sessionId: 'sess-stale',
          agent: 'claude',
          title: 'Stale 5m Claude',
          workspaceId: 'ws-target',
          hostId: 'local',
          branch: 'feat',
          createdAt: now - 30 * 60_000,
          updatedAt: now - 10 * 60_000,
          messageCount: 25,
          totalTokens: 900_000,
          running: true
        },
        {
          sessionId: 'sess-warm-1h',
          agent: 'claude',
          title: 'Warm 1h Claude',
          workspaceId: 'ws-target',
          hostId: 'local',
          branch: 'feat',
          createdAt: now - 30 * 60_000,
          updatedAt: now - 10 * 60_000,
          messageCount: 25,
          totalTokens: 900_000,
          running: true
        }
      ],
      agents: [
        {
          terminalId: 'term-stale',
          title: 'Stale Claude',
          agent: 'claude',
          state: 'waiting',
          stateStartedAt: now - 10 * 60_000,
          sessionId: 'sess-stale'
        },
        {
          terminalId: 'term-warm',
          title: 'Warm Claude',
          agent: 'claude',
          state: 'waiting',
          stateStartedAt: now - 10 * 60_000,
          sessionId: 'sess-warm-1h'
        }
      ]
    })

    const worker = await mountWorker(main, { host })

    // Snapshot accurately exposes cacheStale, cacheTtlSeconds, effectiveThreshold, ttlLowered
    const snap1 = await worker.request('autoCompact.snapshot')
    const staleSess = snap1.sessions.find((s) => s.sessionId === 'sess-stale')
    const warmSess = snap1.sessions.find((s) => s.sessionId === 'sess-warm-1h')
    assert.ok(staleSess)
    assert.equal(staleSess.cacheStale, true)
    assert.equal(staleSess.cacheTtlSeconds, 300)
    assert.equal(staleSess.effectiveThreshold, 150_000)
    assert.equal(staleSess.ttlLowered, true)
    assert.equal(staleSess.overThreshold, true)

    assert.ok(warmSess)
    assert.equal(warmSess.cacheStale, false)
    assert.equal(warmSess.cacheTtlSeconds, 3600)
    assert.equal(warmSess.effectiveThreshold, 200_000)
    assert.equal(warmSess.ttlLowered, false)
    assert.equal(warmSess.overThreshold, false)

    // Focus ws-target with TWO overlapping workspace.changed events -> compacts sess-stale ONCE, skips warm 1h!
    const focusPayload = {
      context: {
        workspaceId: 'ws-target',
        branch: 'feat',
        displayName: 'target',
        terminals: [
          { id: 'term-stale', title: 'Stale Claude' },
          { id: 'term-warm', title: 'Warm Claude' }
        ]
      }
    }
    await Promise.all([
      worker.emit('workspace.changed', focusPayload),
      worker.emit('workspace.changed', focusPayload)
    ])

    const sends = host.callsOf('terminal.sendText')
    assert.equal(sends.length, 1)
    assert.deepEqual(sends[0], { terminalId: 'term-stale', text: '/compact', enter: true })

    // Notification and compaction record both note stale cache!
    const notes = host.callsOf('notifications.show') as { title: string; body?: string }[]
    assert.equal(notes.length, 1)
    assert.ok(notes[0].body?.includes('(stale cache)'))

    const snap2 = await worker.request('autoCompact.snapshot')
    assert.equal(snap2.totalCompactions, 1)
    assert.equal(snap2.history[0].sessionId, 'sess-stale')
    assert.equal(snap2.history[0].staleCache, true)

    // Repeat focus & checkNow on already-compacted stale session MUST NOT loop!
    await worker.emit('workspace.changed', focusPayload)
    const check = await worker.request('autoCompact.checkNow')
    assert.equal(check.compacted, 0)
    assert.equal(host.callsOf('terminal.sendText').length, 1)

    // Now expire the 1h session (>60m idle), toggle ttlAwareCompaction OFF -> MUST NOT compact!
    readingsById['sess-warm-1h'].lastTurnAt = now - 65 * 60_000
    const offSnap = await worker.request('autoCompact.setTtlAware', { ttlAwareCompaction: false })
    assert.equal(offSnap.settings.ttlAwareCompaction, false)
    const warmNowStale = offSnap.sessions.find((s) => s.sessionId === 'sess-warm-1h')
    assert.equal(warmNowStale?.cacheStale, true)
    assert.equal(warmNowStale?.effectiveThreshold, 200_000)
    assert.equal(warmNowStale?.ttlLowered, false)

    await worker.emit('workspace.changed', focusPayload)
    assert.equal(host.callsOf('terminal.sendText').length, 1)

    // Re-enable ttlAwareCompaction -> checkNow compacts the newly expired 1h session!
    await worker.request('autoCompact.setTtlAware', { ttlAwareCompaction: true })
    const check2 = await worker.request('autoCompact.checkNow')
    assert.equal(check2.compacted, 1)
    assert.equal(host.callsOf('terminal.sendText').length, 2)
    assert.deepEqual(host.callsOf('terminal.sendText')[1], {
      terminalId: 'term-warm',
      text: '/compact',
      enter: true
    })

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.setContextReader(null)
  }
})

test('background TTL sweep compacts focused stale sessions, queues unfocused ones once, and stops cleanly on deactivate', async () => {
  const now = Date.now()
  main.setSweepIntervalMs(25)
  main.setContextReader(async (agent, id) => {
    if (id === 'sess-focused-stale') {
      return { contextTokens: 162_000, model: 'gpt-6.2-sol', lastTurnAt: now - 10 * 60_000, source: agent }
    }
    if (id === 'sess-bg-stale') {
      return { contextTokens: 166_000, model: 'claude-sonnet-5-5', lastTurnAt: now - 10 * 60_000, source: agent }
    }
    return null
  })

  try {
    const host = makeHost({
      workspaceContext: {
        workspaceId: 'ws-focused',
        branch: 'main',
        displayName: 'focused',
        terminals: [{ id: 'term-f', title: 'Codex' }]
      },
      sessions: [
        {
          sessionId: 'sess-focused-stale',
          agent: 'codex',
          title: 'Focused Stale Codex',
          workspaceId: 'ws-focused',
          hostId: 'local',
          branch: 'main',
          createdAt: now - 20 * 60_000,
          updatedAt: now - 10 * 60_000,
          messageCount: 18,
          totalTokens: 500_000,
          running: true
        },
        {
          sessionId: 'sess-bg-stale',
          agent: 'claude',
          title: 'Background Stale Claude',
          workspaceId: 'ws-bg',
          hostId: 'local',
          branch: 'feat',
          createdAt: now - 20 * 60_000,
          updatedAt: now - 10 * 60_000,
          messageCount: 22,
          totalTokens: 700_000,
          running: true
        }
      ],
      agents: (params: unknown) => {
        const wsId = (params as { workspaceId?: string } | undefined)?.workspaceId
        if (wsId === 'ws-bg') {
          return {
            agents: [
              {
                terminalId: 'term-bg',
                title: 'Claude',
                agent: 'claude',
                state: 'waiting',
                stateStartedAt: now - 10 * 60_000,
                sessionId: 'sess-bg-stale'
              }
            ]
          }
        }
        return {
          agents: [
            {
              terminalId: 'term-f',
              title: 'Codex',
              agent: 'codex',
              state: 'waiting',
              stateStartedAt: now - 10 * 60_000,
              sessionId: 'sess-focused-stale'
            }
          ]
        }
      }
    })

    const worker = await mountWorker(main, { host })
    // Wait for at least two sweep ticks (25ms interval) to confirm focused compacts once and unfocused queues once.
    await new Promise((resolve) => setTimeout(resolve, 110))

    assert.equal(host.callsOf('terminal.sendText').length, 1)
    assert.deepEqual(host.callsOf('terminal.sendText')[0], {
      terminalId: 'term-f',
      text: '/compact',
      enter: true
    })
    const snap = await worker.request('autoCompact.snapshot')
    assert.equal(snap.totalCompactions, 1)
    assert.equal(snap.history[0].staleCache, true)
    assert.equal(snap.pendingCount, 1)
    assert.equal(snap.sessions.find((s) => s.sessionId === 'sess-bg-stale')?.pending, true)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    main.setSweepIntervalMs(null)
    main.setContextReader(null)
  }
})

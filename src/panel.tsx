// Sidebar panel for Auto Compact (components UI, no build step).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import type { CompactionRecord, Snapshot, TrackedSession } from './protocol'

const PRESETS = [150000, 200000, 220000, 250000] as const

const snapshotAtom = atom<Snapshot | null>(null)
const busyAtom = atom(false)
const statusNoteAtom = atom<string | null>(null)
const errorAtom = atom<string | null>(null)

function formatTokens(tokens: number): string {
  if (tokens >= 1000000) {
    const m = tokens / 1000000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  return `${Math.round(tokens / 1000)}k`
}

function formatContext(s: TrackedSession): string {
  if (s.contextTokens === null) return '—'
  const prefix = s.estimated ? '~' : ''
  const main = `${prefix}${formatTokens(s.contextTokens)}`
  return s.contextWindow ? `${main} / ${formatTokens(s.contextWindow)}` : main
}

function formatSessionDescription(s: TrackedSession): string {
  const parts: string[] = [s.model ? `${s.agent} (${s.model})` : s.agent]
  parts.push(s.state)
  if (s.inFocusedWorkspace === false) parts.push('background')
  if (s.cliffCapReason) parts.push(`cap ${formatTokens(s.effectiveThreshold)}`)
  else if (s.floorGuarded) parts.push(`floor ${formatTokens(s.effectiveThreshold)}`)
  else if (s.ttlLowered && s.contextTokens !== null) parts.push(`ttl ${formatTokens(s.effectiveThreshold)}`)
  if (s.cacheTtlSeconds != null && s.cacheTtlSeconds !== 300) {
    parts.push(`${Math.round(s.cacheTtlSeconds / 60)}m cache`)
  }
  return parts.join(' · ')
}

function formatRecordDescription(rec: CompactionRecord): string {
  const tokStr =
    rec.tokensAfter != null && rec.tokens > rec.tokensAfter
      ? `${formatTokens(rec.tokens)} → ${formatTokens(rec.tokensAfter)} (−${formatTokens(rec.tokens - rec.tokensAfter)})`
      : formatTokens(rec.tokens)
  const tags: string[] = []
  if (rec.trigger === 'manual') tags.push('manual')
  if (rec.staleCache) tags.push('stale cache')
  const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : ''
  return `${rec.agent} · ${tokStr} · ${rec.command || '/compact'}${suffix}`
}

async function refresh(): Promise<void> {
  try {
    set(errorAtom, null)
    const snap = await plugin.request('autoCompact.snapshot')
    set(snapshotAtom, snap)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  }
}

async function toggleEnabled(enabled: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setEnabled', { enabled })
    set(snapshotAtom, snap)
    set(statusNoteAtom, enabled ? 'Auto Compact enabled.' : 'Auto Compact paused.')
  } finally {
    set(busyAtom, false)
  }
}

async function toggleModelCliffs(respectModelCliffs: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setRespectModelCliffs', { respectModelCliffs })
    set(snapshotAtom, snap)
    set(
      statusNoteAtom,
      respectModelCliffs
        ? 'Model pricing-cliff caps enabled (GPT-6 250k · Grok 4.7 180k · Haiku 5.5 85k).'
        : 'Model pricing-cliff caps disabled.'
    )
  } finally {
    set(busyAtom, false)
  }
}

async function toggleTtlAware(ttlAwareCompaction: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setTtlAware', { ttlAwareCompaction })
    set(snapshotAtom, snap)
    set(
      statusNoteAtom,
      ttlAwareCompaction
        ? `TTL-aware compaction enabled (${formatTokens(snap.settings.ttlThresholdTokens)} once cache expires).`
        : 'TTL-aware compaction disabled.'
    )
  } finally {
    set(busyAtom, false)
  }
}

async function setThreshold(thresholdTokens: number): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setThreshold', { thresholdTokens })
    set(snapshotAtom, snap)
    set(statusNoteAtom, `Threshold set to ${formatTokens(thresholdTokens)} context tokens.`)
  } finally {
    set(busyAtom, false)
  }
}

async function checkNow(): Promise<void> {
  set(busyAtom, true)
  try {
    const res = await plugin.request('autoCompact.checkNow')
    set(snapshotAtom, res.snapshot)
    if (res.compacted > 0 && res.pending > 0) {
      set(statusNoteAtom, `Compacted ${res.compacted} idle session(s); ${res.pending} queued for workspace focus.`)
    } else if (res.compacted > 0) {
      set(statusNoteAtom, `Compacted ${res.compacted} idle session(s).`)
    } else if (res.pending > 0) {
      set(statusNoteAtom, `${res.pending} idle session(s) queued — focus their workspace to compact.`)
    } else {
      set(statusNoteAtom, 'No idle sessions over threshold.')
    }
  } finally {
    set(busyAtom, false)
  }
}

async function compactOne(session: TrackedSession): Promise<void> {
  if (!session.terminalId) return
  set(busyAtom, true)
  try {
    const res = await plugin.request('autoCompact.compactSession', {
      terminalId: session.terminalId,
      sessionId: session.sessionId
    })
    set(snapshotAtom, res.snapshot)
    set(
      statusNoteAtom,
      res.sent
        ? `Sent ${session.compactCommand} to ${session.title}.`
        : res.reason ?? 'Terminal did not accept command (must be in the active workspace).'
    )
  } finally {
    set(busyAtom, false)
  }
}

async function clearHistory(): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.clearHistory')
    set(snapshotAtom, snap)
    set(statusNoteAtom, 'History cleared.')
  } finally {
    set(busyAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('autoCompact.updated', (snap) => {
      set(snapshotAtom, snap)
    })
  )
  void refresh()
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const busy = read(busyAtom)
  const note = read(statusNoteAtom)
  const errMsg = read(errorAtom)

  if (errMsg && !snap) {
    return (
      <Stack gap="sm">
        <Callout tone="danger" title="Auto Compact failed to load" icon="error">
          <Text size="xs">{errMsg}</Text>
        </Callout>
        <Button size="xs" variant="outline" onPress={() => void refresh()}>
          Retry
        </Button>
      </Stack>
    )
  }

  if (!snap) {
    return (
      <Stack gap="sm" align="center">
        <Spinner label="Loading Auto Compact" />
        <Text muted size="xs">
          Loading Auto Compact…
        </Text>
      </Stack>
    )
  }

  const { settings, sessions, history, totalCompactions, pendingCount, totalTokensTrimmed, lastError } = snap

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Auto Compact</Heading>
        <Badge tone={settings.enabled ? 'success' : 'warning'}>
          {settings.enabled ? `Active · ${formatTokens(settings.thresholdTokens)}` : 'Paused'}
        </Badge>
      </Row>

      <Card
        title="Rule"
        description="Compacts idle CLI terminal sessions once their latest turn crosses the effective context limit."
      >
        <Stack gap="sm">
          <Switch
            label="Auto-compact idle sessions"
            checked={settings.enabled}
            disabled={busy}
            onChange={(checked) => void toggleEnabled(checked)}
          />
          <Switch
            label="Respect model pricing cliffs"
            checked={settings.respectModelCliffs}
            disabled={busy}
            onChange={(checked) => void toggleModelCliffs(checked)}
          />
          <Switch
            label="TTL-aware"
            checked={settings.ttlAwareCompaction}
            disabled={busy}
            onChange={(checked) => void toggleTtlAware(checked)}
          />
          <Row gap="xs" wrap>
            {PRESETS.map((tokens) => (
              <Button
                key={tokens}
                size="xs"
                variant={settings.thresholdTokens === tokens ? 'solid' : 'outline'}
                tone={settings.thresholdTokens === tokens ? 'accent' : 'neutral'}
                disabled={busy}
                onPress={() => void setThreshold(tokens)}
              >
                {formatTokens(tokens)}
              </Button>
            ))}
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={busy}
              onPress={() => void checkNow()}
            >
              Check now
            </Button>
          </Row>
          <Row gap="xs" wrap>
            <Badge tone="neutral">{`${totalCompactions} compacted`}</Badge>
            {pendingCount > 0 ? <Badge tone="warning">{`${pendingCount} pending focus`}</Badge> : null}
            {totalTokensTrimmed > 0 ? (
              <Badge tone="success">{`${formatTokens(totalTokensTrimmed)} trimmed`}</Badge>
            ) : null}
            {settings.respectModelCliffs ? <Badge tone="accent">Cliff caps on</Badge> : null}
            {settings.ttlAwareCompaction ? (
              <Badge tone="accent">{`TTL ${formatTokens(settings.ttlThresholdTokens)}`}</Badge>
            ) : null}
          </Row>
          <Text muted size="xs">
            Watched: {settings.agents || 'all CLI harnesses'} · Command: {settings.compactCommand} · Cooldown{' '}
            {settings.cooldownSeconds}s · Delta {formatTokens(settings.deltaTokens)} · TTL:{' '}
            {settings.ttlAwareCompaction
              ? `${formatTokens(settings.ttlThresholdTokens)} (${
                  settings.ttlMinutesOverride > 0 ? `${settings.ttlMinutesOverride}m` : 'auto'
                })`
              : 'off'}{' '}
            · Launch:{' '}
            {[
              settings.injectClaudeEnv ? 'Claude env' : null,
              settings.injectCodexFlag ? 'Codex flag' : null
            ]
              .filter(Boolean)
              .join(' + ') || 'off'}
          </Text>
        </Stack>
      </Card>

      {lastError ? (
        <Callout tone="warning" title="Compaction status" icon="warning">
          <Text size="xs">{lastError}</Text>
        </Callout>
      ) : null}

      {note ? (
        <Callout tone="accent" icon="info">
          <Text size="xs">{note}</Text>
        </Callout>
      ) : null}

      <Card title="Running CLI sessions">
        {sessions.length === 0 ? (
          <EmptyState
            title="No running CLI sessions"
            description="Open Claude, Codex, OpenCode, OMP, Pi, Grok, Hermes, Gemini, Droid, or Kimi in an Orca terminal to track live context."
            icon="terminal"
          />
        ) : (
          <List label="Running CLI sessions">
            {sessions.map((s) => {
              const idle = s.state === 'waiting' || s.state === 'done'
              const canCompact = Boolean(s.terminalId) && idle && !busy
              const tokLabel = formatContext(s)
              return (
                <ListItem
                  key={s.sessionId}
                  title={s.title}
                  description={formatSessionDescription(s)}
                  icon="terminal"
                >
                  <Row gap="xs" align="center">
                    {s.pending ? <Badge tone="warning">Pending</Badge> : null}
                    {s.cacheStale ? <Badge tone="neutral">Stale cache</Badge> : null}
                    {s.cliffCapReason ? (
                      <Badge tone="accent">{`Cap ${formatTokens(s.effectiveThreshold)}`}</Badge>
                    ) : s.floorGuarded ? (
                      <Badge tone="neutral">{`Floor ${formatTokens(s.effectiveThreshold)}`}</Badge>
                    ) : s.ttlLowered && s.overThreshold ? (
                      <Badge tone="accent">{`TTL ${formatTokens(s.effectiveThreshold)}`}</Badge>
                    ) : null}
                    <Badge tone={s.overThreshold ? 'warning' : 'neutral'}>{tokLabel}</Badge>
                    {s.terminalId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canCompact}
                        tooltip={
                          s.inFocusedWorkspace === false
                            ? 'Focus this session workspace to send the compact command'
                            : `Send ${s.compactCommand} to this terminal`
                        }
                        onPress={() => void compactOne(s)}
                      >
                        Compact
                      </Button>
                    ) : null}
                  </Row>
                </ListItem>
              )
            })}
          </List>
        )}
      </Card>

      <Card title="Recent compactions">
        {history.length === 0 ? (
          <EmptyState
            title="No compactions yet"
            description={`Sessions that reach ${formatTokens(settings.thresholdTokens)} context tokens while idle will be logged here.`}
            icon="gauge"
          />
        ) : (
          <Stack gap="sm">
            <List label="Recent compactions">
              {history.slice(0, 8).map((rec) => (
                <ListItem
                  key={`${rec.sessionId}-${rec.at}`}
                  title={rec.title}
                  description={formatRecordDescription(rec)}
                  icon="check"
                >
                  <Text muted size="xs">
                    <RelativeTime at={rec.at} />
                  </Text>
                </ListItem>
              ))}
            </List>
            <Row justify="end">
              <Button size="xs" variant="ghost" disabled={busy} onPress={() => void clearHistory()}>
                Clear history
              </Button>
            </Row>
          </Stack>
        )}
      </Card>

      <Text muted size="xs">
        Sends /compact (or /compress for Hermes, Gemini, Qwen) to idle terminals, lowers threshold on expired prompt
        caches, queues unfocused workspaces until focused, and sets Claude env + Codex -c token limit on launch.
      </Text>
    </Stack>
  )
}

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
import type { Snapshot, TrackedSession } from './protocol'

const PRESETS = [100000, 200000, 300000] as const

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
    set(
      statusNoteAtom,
      res.compacted > 0
        ? `Compacted ${res.compacted} idle session(s).`
        : 'No idle sessions over threshold.'
    )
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
        : 'Terminal did not accept command (must be in the active workspace).'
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

  const { settings, sessions, history, totalCompactions } = snap

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Auto Compact</Heading>
        <Badge tone={settings.enabled ? 'success' : 'warning'}>
          {settings.enabled ? `Active · ${formatTokens(settings.thresholdTokens)}` : 'Paused'}
        </Badge>
      </Row>

      <Card title="Rule" description="Compacts idle CLI terminal sessions once their latest turn crosses the context limit.">
        <Stack gap="sm">
          <Switch
            label="Auto-compact idle sessions"
            checked={settings.enabled}
            disabled={busy}
            onChange={(checked) => void toggleEnabled(checked)}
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
          <Text muted size="xs">
            Watched: {settings.agents || 'all CLI harnesses'} · Command: {settings.compactCommand} · Cooldown{' '}
            {settings.cooldownSeconds}s · Delta {formatTokens(settings.deltaTokens)} · Total run: {totalCompactions}
          </Text>
        </Stack>
      </Card>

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
                  description={`${s.agent} · ${tokLabel} context · ${s.state}`}
                  icon="terminal"
                >
                  <Row gap="xs" align="center">
                    <Badge tone={s.overThreshold ? 'warning' : 'neutral'}>{tokLabel}</Badge>
                    {s.terminalId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canCompact}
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
                  description={`${rec.agent} · ${formatTokens(rec.tokens)} · ${rec.command || '/compact'} (${rec.trigger})`}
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
        Auto command sends /compact (or /compress for Hermes, Gemini, and Qwen Code) to idle active-workspace terminals,
        and sets CLAUDE_CODE_AUTO_COMPACT_WINDOW on Claude launches.
      </Text>
    </Stack>
  )
}

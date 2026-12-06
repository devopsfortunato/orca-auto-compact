// Sidebar panel for Auto Compact (Orca components UI, browser-bundle safe).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import type { CompactionRecord, SessionPhase, Snapshot, TrackedSession } from './protocol'

const PRESETS = [150000, 200000, 220000, 250000] as const

const PHASE_BADGE: Record<Exclude<SessionPhase, 'NEUTRAL'>, { label: string; tone: Tone }> = {
  PHASE_COMPLETE: { label: 'Clean boundary', tone: 'success' },
  ACTIVE_DEBUG: { label: 'Debugging', tone: 'accent' },
  STUCK_ERROR_LOOP: { label: 'Error loop', tone: 'danger' },
  END_OF_SESSION_LIKELY: { label: 'Wrap-up', tone: 'neutral' }
}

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

function formatPrefixBloatWarning(s: TrackedSession): string | null {
  if (!s.prefixBloated || s.observedPrefixTokens === null) return null
  const pct =
    s.effectiveThreshold > 0 ? Math.round((s.observedPrefixTokens / s.effectiveThreshold) * 100) : 0
  return `Static prefix ${formatTokens(s.observedPrefixTokens)} (${pct}% of cap) — disable unused MCP servers to cut Turn-1 cost`
}

function formatSessionDescription(s: TrackedSession): string {
  const parts: string[] = [s.model ? `${s.agent} (${s.model})` : s.agent]
  parts.push(s.state)
  parts.push(s.focusCapable ? 'focus' : `bare ${s.compactCommand}`)
  if (s.inFocusedWorkspace === false) parts.push('background')
  if (s.cliffCapReason) parts.push(`cap ${formatTokens(s.effectiveThreshold)}`)
  else if (s.floorGuarded) parts.push(`floor ${formatTokens(s.effectiveThreshold)}`)
  else if (s.ttlLowered && s.contextTokens !== null) parts.push(`ttl ${formatTokens(s.effectiveThreshold)}`)
  else if (s.adaptiveApplied) parts.push(`auto ${formatTokens(s.effectiveThreshold)}`)
  if (s.cacheTtlSeconds != null && s.cacheTtlSeconds !== 300) {
    parts.push(`${Math.round(s.cacheTtlSeconds / 60)}m cache`)
  }
  return parts.join(' · ')
}

function formatCommandHead(command: string): string {
  const trimmed = (command || '/compact').trim()
  if (!trimmed) return '/compact'
  if (/^\/compact\s+handoff(?:\s|$)/i.test(trimmed)) return '/compact handoff'
  const firstSpace = trimmed.search(/\s/)
  return firstSpace > 0 ? trimmed.slice(0, firstSpace) : trimmed
}

function formatTriggerReason(reason: string | undefined): string | null {
  if (!reason) return null
  switch (reason) {
    case 'phase-complete-soft-band':
      return 'clean boundary'
    case 'error-loop-recovery':
      return 'error loop'
    case 'stale-cache':
      return 'stale cache'
    case 'hard-cliff-ceiling':
      return 'pricing cliff'
    case 'hard-ceiling':
      return 'hard cap'
    case 'classic-threshold':
      return 'threshold'
    case 'manual':
      return 'manual'
    default:
      return reason
  }
}

function formatRecordDescription(rec: CompactionRecord): string {
  const tokStr =
    rec.tokensAfter != null && rec.tokens > rec.tokensAfter
      ? `${formatTokens(rec.tokens)} → ${formatTokens(rec.tokensAfter)} (−${formatTokens(rec.tokens - rec.tokensAfter)})`
      : formatTokens(rec.tokens)
  const tags: string[] = []
  const pushTag = (tag: string | null): void => {
    if (tag && !tags.includes(tag)) tags.push(tag)
  }
  if (rec.focusPromptUsed) pushTag('focus')
  if (rec.trigger === 'manual') pushTag('manual')
  if (rec.staleCache) pushTag('stale cache')
  pushTag(formatTriggerReason(rec.triggerReason))
  const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : ''
  return `${rec.agent} · ${tokStr} · ${formatCommandHead(rec.command)}${suffix}`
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

async function toggleStructuredFocus(structuredFocusPrompt: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setStructuredFocus', { structuredFocusPrompt })
    set(snapshotAtom, snap)
    set(
      statusNoteAtom,
      structuredFocusPrompt
        ? 'Structured anchor focus prompts enabled on Claude, OMP, Pi, and Hermes.'
        : 'Structured focus prompts disabled (bare /compact or /compress).'
    )
  } finally {
    set(busyAtom, false)
  }
}

async function togglePhaseAware(phaseAwareTriggers: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setPhaseAware', { phaseAwareTriggers })
    set(snapshotAtom, snap)
    set(
      statusNoteAtom,
      phaseAwareTriggers
        ? 'Phase-aware compaction timing enabled (soft boundary, debug grace, end-of-session deferral).'
        : 'Phase-aware timing disabled (classic threshold trigger).'
    )
  } finally {
    set(busyAtom, false)
  }
}

async function toggleOmpHandoff(ompUseBackgroundHandoff: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setOmpHandoff', { ompUseBackgroundHandoff })
    set(snapshotAtom, snap)
    set(
      statusNoteAtom,
      ompUseBackgroundHandoff
        ? 'OMP background /compact handoff enabled.'
        : 'OMP standard /compact mode restored.'
    )
  } finally {
    set(busyAtom, false)
  }
}

async function toggleClaudeGuardrails(claudeIngressGuardrails: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setClaudeGuardrails', { claudeIngressGuardrails })
    set(snapshotAtom, snap)
    set(
      statusNoteAtom,
      claudeIngressGuardrails
        ? 'Local Claude Code >250KB Read guardrail enabled (400-line cap on unbounded reads).'
        : 'Local Claude Code Read guardrail disabled.'
    )
  } finally {
    set(busyAtom, false)
  }
}

async function enableAdaptivePrefix(): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setAdaptivePrefix', {
      adaptivePrefixThreshold: true
    })
    set(snapshotAtom, snap)
    set(
      statusNoteAtom,
      `Adaptive prefix threshold enabled (prefix + ${formatTokens(snap.settings.workingHeadroomTokens)} headroom).`
    )
  } finally {
    set(busyAtom, false)
  }
}

async function setThreshold(thresholdTokens: number): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('autoCompact.setThreshold', {
      thresholdTokens,
      adaptivePrefixThreshold: false
    })
    set(snapshotAtom, snap)
    set(statusNoteAtom, `Fixed threshold set to ${formatTokens(thresholdTokens)} context tokens.`)
  } finally {
    set(busyAtom, false)
  }
}

async function copyClaudeSnippet(snippet: string): Promise<void> {
  try {
    const nav = (
      globalThis as { navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } } }
    ).navigator
    if (nav?.clipboard?.writeText) {
      await nav.clipboard.writeText(snippet)
      set(statusNoteAtom, 'Copied CLAUDE.md Compact Instructions snippet.')
      return
    }
    set(statusNoteAtom, 'Clipboard unavailable here — select and copy the snippet below.')
  } catch {
    set(statusNoteAtom, 'Could not write to clipboard — select and copy the snippet below.')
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

  const {
    settings,
    sessions,
    history,
    totalCompactions,
    pendingCount,
    totalTokensTrimmed,
    lastError,
    claudeCompactSnippet,
    amnesiaAvgRatio,
    wastedCompactionCount
  } = snap

  const activeThresholdLabel = settings.adaptivePrefixThreshold
    ? 'Auto'
    : formatTokens(settings.thresholdTokens)

  const bloatedSessions = sessions.filter(
    (s) => s.prefixBloated && s.observedPrefixTokens !== null
  )

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Auto Compact</Heading>
        <Badge tone={settings.enabled ? 'success' : 'warning'}>
          {settings.enabled ? `Active · ${activeThresholdLabel}` : 'Paused'}
        </Badge>
      </Row>

      <Card
        title="Rule"
        description="Compacts idle CLI terminal sessions once live context crosses the effective limit."
      >
        <Stack gap="sm">
          <Switch
            label="Auto-compact idle sessions"
            checked={settings.enabled}
            disabled={busy}
            onChange={(checked) => void toggleEnabled(checked)}
          />
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant={settings.adaptivePrefixThreshold ? 'solid' : 'outline'}
              tone={settings.adaptivePrefixThreshold ? 'accent' : 'neutral'}
              disabled={busy}
              tooltip={`Adaptive prefix + ${formatTokens(settings.workingHeadroomTokens)} headroom (clamped 150k–240k)`}
              onPress={() => void enableAdaptivePrefix()}
            >
              Auto
            </Button>
            {PRESETS.map((tokens) => {
              const active = !settings.adaptivePrefixThreshold && settings.thresholdTokens === tokens
              return (
                <Button
                  key={tokens}
                  size="xs"
                  variant={active ? 'solid' : 'outline'}
                  tone={active ? 'accent' : 'neutral'}
                  disabled={busy}
                  onPress={() => void setThreshold(tokens)}
                >
                  {formatTokens(tokens)}
                </Button>
              )
            })}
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
          <Switch
            label="Smart focus"
            checked={settings.structuredFocusPrompt}
            disabled={busy}
            onChange={(checked) => void toggleStructuredFocus(checked)}
          />
          <Switch
            label="Phase triggers"
            checked={settings.phaseAwareTriggers}
            disabled={busy}
            onChange={(checked) => void togglePhaseAware(checked)}
          />
          <Switch
            label="Model cliffs"
            checked={settings.respectModelCliffs}
            disabled={busy}
            onChange={(checked) => void toggleModelCliffs(checked)}
          />
          <Switch
            label={`TTL stale ${formatTokens(settings.ttlThresholdTokens)}`}
            checked={settings.ttlAwareCompaction}
            disabled={busy}
            onChange={(checked) => void toggleTtlAware(checked)}
          />
          <Row gap="xs" wrap>
            <Badge tone="neutral">{`${totalCompactions} compacted`}</Badge>
            {pendingCount > 0 ? <Badge tone="warning">{`${pendingCount} pending focus`}</Badge> : null}
            {totalTokensTrimmed > 0 ? (
              <Badge tone="success">{`${formatTokens(totalTokensTrimmed)} trimmed`}</Badge>
            ) : null}
            {amnesiaAvgRatio !== null ? (
              <Badge
                tone={
                  amnesiaAvgRatio <= 1.3 ? 'success' : amnesiaAvgRatio >= 1.8 ? 'warning' : 'neutral'
                }
              >
                {`Post-compact read ratio ${amnesiaAvgRatio.toFixed(1)}x`}
              </Badge>
            ) : null}
            {wastedCompactionCount > 0 ? (
              <Badge tone="warning">{`${wastedCompactionCount} wasted (<10 turns)`}</Badge>
            ) : null}
          </Row>
          <Text muted size="xs">
            Mode:{' '}
            {settings.adaptivePrefixThreshold
              ? `Auto (+${formatTokens(settings.workingHeadroomTokens)} headroom, fallback ${formatTokens(settings.thresholdTokens)})`
              : `Fixed ${formatTokens(settings.thresholdTokens)}`}{' '}
            · Watched: {settings.agents || 'all CLI harnesses'} · Command: {settings.compactCommand} ·
            Cooldown {settings.cooldownSeconds}s · Delta {formatTokens(settings.deltaTokens)} · TTL:{' '}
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

      <Collapsible
        title="Advanced & CLAUDE.md"
        description="Optional harness modes and standing mid-run instructions"
        defaultOpen={false}
      >
        <Stack gap="sm">
          <Switch
            label="OMP bg handoff"
            checked={settings.ompUseBackgroundHandoff}
            disabled={busy}
            onChange={(checked) => void toggleOmpHandoff(checked)}
          />
          <Switch
            label="Claude >250KB Read guard"
            checked={settings.claudeIngressGuardrails}
            disabled={busy}
            onChange={(checked) => void toggleClaudeGuardrails(checked)}
          />
          <Separator />
          <Row justify="between" align="center">
            <Text size="xs" weight="medium">
              CLAUDE.md Compact Instructions
            </Text>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              disabled={busy}
              tooltip="Copy read-only snippet to paste into CLAUDE.md"
              onPress={() => void copyClaudeSnippet(claudeCompactSnippet)}
            >
              Copy
            </Button>
          </Row>
          <Text muted size="xs">
            Paste into CLAUDE.md so native mid-run auto-compactions preserve rules, edited files, and
            active errors (Auto Compact never modifies repository files).
          </Text>
          <CodeView
            code={claudeCompactSnippet}
            language="markdown"
            label="CLAUDE.md Compact Instructions"
            wrap
            maxHeight="sm"
          />
        </Stack>
      </Collapsible>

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
          <Stack gap="sm">
            <List label="Running CLI sessions">
              {sessions.map((s) => {
                const idle = s.state === 'waiting' || s.state === 'done'
                const canCompact = Boolean(s.terminalId) && idle && !busy
                const tokLabel = formatContext(s)
                const phaseBadge = s.phase !== 'NEUTRAL' ? PHASE_BADGE[s.phase] : null
                return (
                  <ListItem
                    key={s.sessionId}
                    title={s.title}
                    description={formatSessionDescription(s)}
                    icon="terminal"
                  >
                    <Row gap="xs" align="center" wrap>
                      {phaseBadge ? <Badge tone={phaseBadge.tone}>{phaseBadge.label}</Badge> : null}
                      {s.pending ? <Badge tone="warning">Pending</Badge> : null}
                      {s.cacheStale ? <Badge tone="neutral">Stale cache</Badge> : null}
                      {s.cliffCapReason ? (
                        <Badge tone="accent">{`Cap ${formatTokens(s.effectiveThreshold)}`}</Badge>
                      ) : s.floorGuarded ? (
                        <Badge tone="neutral">{`Floor ${formatTokens(s.effectiveThreshold)}`}</Badge>
                      ) : s.ttlLowered && s.overThreshold ? (
                        <Badge tone="accent">{`TTL ${formatTokens(s.effectiveThreshold)}`}</Badge>
                      ) : s.adaptiveApplied ? (
                        <Badge tone="accent">{`Auto ${formatTokens(s.effectiveThreshold)}`}</Badge>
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
            {bloatedSessions.map((s) => {
              const warning = formatPrefixBloatWarning(s)
              if (!warning) return null
              return (
                <Callout
                  key={`prefix-bloat-${s.sessionId}`}
                  tone="warning"
                  title={sessions.length > 1 ? s.title : undefined}
                  icon="warning"
                >
                  <Text size="xs">{warning}</Text>
                </Callout>
              )
            })}
          </Stack>
        )}
      </Card>

      <Card title="Recent compactions">
        {history.length === 0 ? (
          <EmptyState
            title="No compactions yet"
            description={
              settings.adaptivePrefixThreshold
                ? 'Sessions that cross their adaptive limit while idle will be logged here.'
                : `Sessions that reach ${formatTokens(settings.thresholdTokens)} context tokens while idle will be logged here.`
            }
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
        Sends capability-gated focus /compact (or /compress) to idle terminals, times clean task
        boundaries and stale caches, sizes thresholds from observed prefix headroom, queues unfocused
        workspaces, and configures Claude env + Codex -c limits on launch.
      </Text>
    </Stack>
  )
}

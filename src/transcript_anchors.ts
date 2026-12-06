// Deterministic, zero-LLM transcript anchor extractor and focus-prompt builder for
// capability-gated `/compact <focus>` / `/compress <focus>` commands.
//
// Security & scientific invariants:
// - Strict harness capability gate: focus text is ONLY appended for binary-verified
//   focus-capable harnesses (`claude`, `omp`, `pi`, `hermes`). Non-focus harnesses
//   (e.g. OpenCode strict exact-match `/compact`, Codex, Grok, Gemini, Qwen Code)
//   ALWAYS receive the bare command untouched.
// - Provenance isolation (Compaction Laundering arXiv:2610.29869 & AC3 arXiv:2611.00518):
//   user constraints and objectives are extracted ONLY from authenticated `role === 'user'`
//   messages (never tool outputs, `tool_result` blocks, assistant prose, or system prompts)
//   and scrubbed of spoofed role headers and control characters.
// - Anti-drift canonical pinning ("Never compact a compaction", arXiv:2609.26779):
//   captures initial 1-3 user turns from the transcript head (128 KiB) before Compaction #1
//   and re-pins verbatim canonical constraints ahead of later tail constraints.
// - End-positioned active goal (CRE arXiv:2605.23170) + lossless transcript path pointer
//   (GrepMem arXiv:2611.25123) + Hermes anywhere-flag sanitization (`--preview`, `--dry-run`,
//   `--aggressive`) inside a strictly single-line <= 1000-char PTY-safe command.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { extname } from 'node:path'

const HEAD_BYTES = 128 * 1024
const TAIL_BYTES = 512 * 1024
const MAX_MODIFIED_FILES = 8
const MAX_FAILED_APPROACHES = 2
const MAX_OBJECTIVE_CHARS = 160
const MAX_ERROR_STATE_CHARS = 180
const MAX_ERROR_SNIPPET_CHARS = 110
const MAX_CANONICAL_USER_TURNS = 3

export const MAX_FOCUS_COMMAND_CHARS = 1000

export const FOCUS_CAPABLE_AGENTS = new Set(['claude', 'omp', 'pi', 'hermes'])

export interface AnchorToolSignal {
  tool: string
  filePath?: string | null
  command?: string | null
  failed?: boolean
  errorSnippet?: string | null
  timestamp?: number
}

export interface CanonicalSessionAnchors {
  canonicalGoal: string | null
  canonicalConstraints: string[]
}

export interface ExtractedAnchors {
  userConstraints: string[]
  modifiedFiles: string[]
  testAndErrorState: string | null
  failedApproaches: string[]
  activeObjective: string | null
  transcriptPath: string | null
  canonicalGoal: string | null
  canonicalConstraints: string[]
}

export interface ExtractTranscriptAnchorsOptions {
  agent?: string
  transcriptPath?: string | null
  existingCanonical?: CanonicalSessionAnchors | null
  liveToolSignals?: readonly AnchorToolSignal[]
  /** Optional raw head text override (primarily for unit tests without disk I/O). */
  headText?: string | null
  /** Optional raw tail text override (primarily for unit tests without disk I/O). */
  tailText?: string | null
}

export interface BuildFocusCompactCommandOptions {
  agent: string
  baseCommand: string
  compactCommandSetting: string
  structuredFocusPrompt: boolean
  ompUseBackgroundHandoff?: boolean
  anchors: ExtractedAnchors
  extraFailedSummary?: string | null
}

/** Ready-to-copy standing CLAUDE.md snippet for native mid-run Claude Code auto-compaction. */
export const CLAUDE_MD_COMPACT_SNIPPET = [
  '## Compact Instructions',
  '',
  'When compacting this conversation, preserve the following in order:',
  '1. **User constraints & prohibitions (verbatim):** Keep every explicit "do not", "never", "must not", and scope restriction from the user\'s messages intact.',
  '2. **Modified files & exact identifiers:** List exact file paths, symbol names, config keys, and line numbers edited or under investigation.',
  '3. **Verified test & error state:** Record the latest test/build commands, exact failing assertions or errors, and dead-end approaches already tried. Never mark an unresolved error as fixed.',
  '4. **Evidence grounding:** Ground every decision in observed tool output only; do not invent or assume unverified state.',
  '5. **Active objective (place last):** Restate the user\'s current goal and exact next verification step at the end of the summary.'
].join('\n')

const USER_CONSTRAINT_RE =
  /\b(do not|don['’]t|never|must not|only edit|keep|preserve|without|no\s+\w+\s+changes|do not touch|don['’]t touch|must stay|forbidden)\b/i

const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g
const CONTROL_AND_BIDI_RE =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g
const SPOOFED_BRACKET_ROLE_RE =
  /\[+\s*(?:user|system|assistant|developer|human|tool|model|admin|instructions?)\s*\]+\s*:?/gi
const SPOOFED_XML_ROLE_RE =
  /<\/?\s*(?:user|system|assistant|developer|human|tool|system[-_ ]?reminder|instructions?)(?:\s[^>]*)?>/gi
const SPOOFED_LLAMA_SYS_RE = /<<\/?\s*SYS\s*>>/gi
const SPOOFED_LINE_ROLE_PREFIX_RE = /^(?:#{1,6}\s*)?(?:user|system|assistant|developer|human)\s*:\s*/i

const HERMES_DANGEROUS_FLAG_RE =
  /(?<![A-Za-z0-9_-])--(?:preview|dry-run|aggressive)(?:=[^\s,;)\]}"'`]*)?(?![A-Za-z0-9_-])/gi

const SYSTEM_ENVELOPE_TAG_RE =
  /<(system-reminder|ide_opened_file|ide_selection|command-name|command-message|command-args|local-command-stdout|local-command-caveat)\b[^>]*>[\s\S]*?<\/\1>/gi

const SLASH_COMMAND_RE = /^\/[a-z][a-z0-9_-]*(?:\s|$)/i
const TRIVIAL_ACK_RE =
  /^(?:ok|okay|k|yes|y|yep|yeah|no|n|nope|sure|thanks|thank you|thx|ty|continue|go|go ahead|proceed|lgtm|sounds good|do it|please continue|next|done|great|nice|cool|fine)[.!?\s]*$/i

const SQLITE_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3', '.wal', '.shm'])

const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'multiedit',
  'multi_edit',
  'patch',
  'apply_patch',
  'applypatch',
  'notebookedit',
  'notebook_edit',
  'edit_file',
  'write_file',
  'patch_file',
  'create_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace_editor',
  'str_replace_based_edit_tool'
])

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'terminal',
  'run_command',
  'execute_command',
  'exec',
  'cmd',
  'powershell',
  'pwsh',
  'sh',
  'zsh',
  'run_shell_command'
])

const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'readfile',
  'read_many_files',
  'view',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'glob',
  'glob_files',
  'ls',
  'list_dir',
  'list_files',
  'search',
  'search_files',
  'file_search',
  'find',
  'find_by_name',
  'find_files',
  'web_fetch',
  'webfetch',
  'web_search',
  'websearch',
  'fetch',
  'cat',
  'head',
  'tail',
  'get_file',
  'inspect'
])

const MEANINGFUL_TEXT_RE = /[\p{L}\p{N}]/u
const EMPTY_ERROR_PREFIX_RE = /^(?:avoid retrying|none;?\s*latest|fail|pass)\s*:?\s*$/i

const TEST_OR_BUILD_CMD_RE =
  /\b(pytest|py\.test|vitest|jest|mocha|ava|tap|cargo\s+(?:test|check|build|clippy)|go\s+(?:test|build|vet)|npm\s+(?:run\s+)?(?:test|build|lint|typecheck|check)|pnpm\s+(?:run\s+)?(?:test|build|lint|typecheck|check)|yarn\s+(?:test|build|lint|typecheck|check)|bun\s+(?:test|run\s+(?:test|build)|build)|node\s+--test|node\s+scripts\/(?:ci-test|validate-plugin)|orca(?:\.exe)?\s+plugin\s+(?:test|check|validate)|tsc\b|eslint\b|ruff\b|mypy\b|flake8\b|make\s+(?:test|check|build)|gradle\s+(?:test|build)|mvn\s+(?:test|verify)|dotnet\s+(?:test|build)|rspec\b|phpunit\b|ctest\b)\b/i

const NONZERO_EXIT_RE =
  /\b(?:exit(?:ed(?:\s+with)?)?\s+(?:code|status)\s+[1-9]\d*|returned\s+non-zero\s+exit\s+status\s+[1-9]\d*)\b/i

const ERROR_BANNER_RE =
  /(?:^|\n)\s*(?:(?<!0\s+)FAIL(?:ED)?\b|AssertionError\b|TypeError\b|ReferenceError\b|SyntaxError\b|RangeError\b|Traceback \(most recent call last\)|error TS\d+|npm ERR!|Command failed|panic:|Segmentation fault|ModuleNotFoundError\b|ImportError\b|Cannot find module\b|ENOENT:|EACCES:|SyntaxError:)/m

const ERROR_LINE_HINT_RE =
  /(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|error TS\d+|(?<!0\s+)FAIL(?:ED)?\b|Command failed|panic:|Cannot find module|ModuleNotFoundError|ImportError|exit(?:ed)?\s+(?:with\s+)?code\s+[1-9]\d*|Error:)/i

const PASSING_SUMMARY_ONLY_RE =
  /\b(?:0\s+failed|0\s+failures|0\s+errors|all\s+\d+\s+tests?\s+passed|tests?\s+passed)\b/i

/** Returns true iff `agent` is a binary-verified harness that accepts inline `/compact <focus>` / `/compress <focus>`. */
export function isFocusCapableAgent(agent: string): boolean {
  if (typeof agent !== 'string') return false
  return FOCUS_CAPABLE_AGENTS.has(agent.trim().toLowerCase())
}

function truncateCleanly(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars <= 3) return text.slice(0, maxChars).trimEnd()
  const cutoff = maxChars - 3
  const slice = text.slice(0, cutoff)
  const lastSpace = slice.lastIndexOf(' ')
  const chosen = lastSpace >= Math.floor(cutoff * 0.6) ? slice.slice(0, lastSpace) : slice
  return `${chosen.replace(/[\s,;:-]+$/, '')}...`
}

/**
 * Strips ANSI/control/BiDi characters, neutralizes spoofed role prefixes (`[User]:`, `[System]:`,
 * `[Assistant]:`, `<user>`, `<system>`, etc.), collapses newlines to `; ` and whitespace to single
 * spaces, and trims cleanly to `maxChars`.
 */
export function sanitizeAnchorText(text: string, maxChars: number): string {
  if (typeof text !== 'string' || maxChars <= 0) return ''
  let cleaned = text.replace(ANSI_ESCAPE_RE, '').replace(CONTROL_AND_BIDI_RE, '')
  cleaned = cleaned.replace(/\r\n|\r/g, '\n')

  const rawLines = cleaned.split('\n')
  const keptLines: string[] = []
  for (const rawLine of rawLines) {
    let line = rawLine.trim()
    if (!line) continue
    // Run bounded passes to defeat nested spoof bypasses like `[[User]]:` or `<sy<system>stem>`.
    for (let pass = 0; pass < 3; pass += 1) {
      const prev = line
      line = line
        .replace(SPOOFED_BRACKET_ROLE_RE, '')
        .replace(SPOOFED_XML_ROLE_RE, '')
        .replace(SPOOFED_LLAMA_SYS_RE, '')
        .replace(/^\s+/, '')
        .replace(SPOOFED_LINE_ROLE_PREFIX_RE, '')
      if (line === prev) break
    }
    line = line.replace(/[ \t\f\v]+/g, ' ').replace(/^[;:\s]+/, '').replace(/[;\s]+$/, '')
    if (line) keptLines.push(line)
  }

  let joined = keptLines.join('; ')
  joined = joined
    .replace(/(?:;\s*){2,}/g, '; ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/^;\s*/, '')
    .replace(/\s*;$/, '')
    .trim()

  return truncateCleanly(joined, maxChars)
}

/**
 * Strips standalone Hermes `/compress` parser flags (`--preview`, `--dry-run`, `--aggressive`)
 * anywhere in `text` (case-insensitive), because `hermes_cli/partial_compress.py` scans the
 * entire argument string rather than only index 0. Collapses empty delimiter shells left behind
 * by stripped flags (while preserving code calls like `foo()`).
 */
export function sanitizeHermesFocusText(text: string): string {
  if (typeof text !== 'string') return ''
  let out = text.replace(/\r\n|\r|\n/g, ' ')
  let strippedAny = false
  for (let pass = 0; pass < 3; pass += 1) {
    const prev = out
    out = out.replace(HERMES_DANGEROUS_FLAG_RE, '')
    if (out !== prev) {
      strippedAny = true
    } else {
      break
    }
  }
  if (strippedAny) {
    for (let pass = 0; pass < 3; pass += 1) {
      const prev = out
      out = out
        .replace(/(?<!\w)(?:\([\s,;:-]*\)|\[[\s,;:-]*\]|\{[\s,;:-]*\})/g, '')
        .replace(/(?<!\w)(?:""|''|``)(?!\w)/g, '')
      if (out === prev) break
    }
  }
  out = out
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:)\]])/g, '$1')
    .replace(/([(\[])\s+/g, '$1')
    .replace(/(?:;\s*){2,}/g, '; ')
    .replace(/^[\s;,:]+/, '')
    .replace(/[\s;]+$/, '')
    .trim()
  if (strippedAny && !MEANINGFUL_TEXT_RE.test(out)) return ''
  return out
}

function normalizeDedupKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function stripSystemEnvelopes(text: string): string {
  return text.replace(SYSTEM_ENVELOPE_TAG_RE, ' ')
}

function splitCandidateClauses(rawText: string): string[] {
  const withoutEnvelopes = stripSystemEnvelopes(rawText)
  const clauses: string[] = []
  for (const rawLine of withoutEnvelopes.replace(/\r\n|\r/g, '\n').split('\n')) {
    const line = rawLine.trim().replace(/^(?:[-*•]+|\d+[.)])\s+/, '')
    if (!line || SLASH_COMMAND_RE.test(line)) continue
    const parts = line.split(/(?<!\b(?:e\.g|i\.e|vs|etc|mr|ms|dr))(?<=[.!?])\s+/i)
    for (const part of parts) {
      const trimmed = part.trim()
      if (trimmed) clauses.push(trimmed)
    }
  }
  return clauses
}

/**
 * Extracts imperative/prohibitive user rules ONLY from authenticated user messages.
 * Callers must pass strictly `role === 'user'` human texts (never tool outputs, assistant prose,
 * or system prompts).
 */
export function extractUserConstraints(
  userTexts: readonly string[],
  maxItems = 4,
  maxTotalChars = 240
): string[] {
  if (!Array.isArray(userTexts) || maxItems <= 0 || maxTotalChars <= 0) return []

  const results: string[] = []
  const seen = new Set<string>()
  let usedChars = 0

  for (const rawMsg of userTexts) {
    if (typeof rawMsg !== 'string') continue
    const trimmedMsg = stripSystemEnvelopes(rawMsg).trim()
    if (!trimmedMsg || SLASH_COMMAND_RE.test(trimmedMsg)) continue

    for (const clause of splitCandidateClauses(trimmedMsg)) {
      if (results.length >= maxItems) return results
      const sanitized = sanitizeAnchorText(clause, Math.min(120, maxTotalChars))
      if (sanitized.length < 6 || !USER_CONSTRAINT_RE.test(sanitized)) continue

      const key = normalizeDedupKey(sanitized)
      if (!key || seen.has(key)) continue

      const sepLen = results.length > 0 ? 2 : 0
      const remaining = maxTotalChars - usedChars - sepLen
      if (remaining < 16) {
        if (results.length === 0 && maxTotalChars >= 6) {
          const clipped = sanitizeAnchorText(sanitized, maxTotalChars)
          if (clipped && USER_CONSTRAINT_RE.test(clipped)) {
            results.push(clipped)
          }
        }
        return results
      }

      if (sanitized.length <= remaining) {
        results.push(sanitized)
        seen.add(key)
        usedChars += sepLen + sanitized.length
      } else if (results.length === 0 || remaining >= 48) {
        const clipped = sanitizeAnchorText(sanitized, remaining)
        if (clipped.length >= 6 && USER_CONSTRAINT_RE.test(clipped)) {
          const clippedKey = normalizeDedupKey(clipped)
          if (clippedKey && !seen.has(clippedKey)) {
            results.push(clipped)
            seen.add(clippedKey)
            usedChars += sepLen + clipped.length
          }
        }
        if (results.length >= maxItems || maxTotalChars - usedChars < 24) return results
      }
    }
  }

  return results
}

function mergeConstraintLists(
  primary: readonly string[],
  secondary: readonly string[],
  maxItems = 4,
  maxTotalChars = 240
): string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  let usedChars = 0

  const addCandidate = (raw: string): void => {
    if (merged.length >= maxItems) return
    const sepLen = merged.length > 0 ? 2 : 0
    const remaining = maxTotalChars - usedChars - sepLen
    if (remaining < 16 && merged.length > 0) return

    const limit = Math.min(120, Math.max(remaining, 0))
    const clean = sanitizeAnchorText(raw, limit)
    if (clean.length < 4) return
    const key = normalizeDedupKey(clean)
    if (!key || seen.has(key)) return

    if (clean.length <= remaining) {
      merged.push(clean)
      seen.add(key)
      usedChars += sepLen + clean.length
    } else if (merged.length === 0 && maxTotalChars > 0) {
      const clipped = sanitizeAnchorText(raw, maxTotalChars)
      if (clipped) {
        merged.push(clipped)
        seen.add(normalizeDedupKey(clipped))
        usedChars = clipped.length
      }
    }
  }

  for (const item of primary) addCandidate(item)
  for (const item of secondary) addCandidate(item)
  return merged
}

interface HeadTailReadResult {
  headText: string
  tailText: string
  isWholeFile: boolean
}

function readTranscriptHeadAndTail(filePath: string, readHead: boolean): HeadTailReadResult | null {
  if (!filePath || SQLITE_EXTENSIONS.has(extname(filePath).toLowerCase())) {
    return null
  }
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    const size = st.size
    if (size <= 0) return { headText: '', tailText: '', isWholeFile: true }

    // Peek header bytes to reject SQLite databases regardless of file extension.
    const probeLen = Math.min(16, size)
    const probe = Buffer.alloc(probeLen)
    readSync(fd, probe, 0, probeLen, 0)
    if (probe.toString('utf8').startsWith('SQLite format 3')) {
      return null
    }

    if (size <= TAIL_BYTES) {
      const buf = Buffer.alloc(size)
      readSync(fd, buf, 0, size, 0)
      const whole = buf.toString('utf8')
      return { headText: whole, tailText: whole, isWholeFile: true }
    }

    let headText = ''
    if (readHead) {
      const headLen = Math.min(HEAD_BYTES, size)
      const headBuf = Buffer.alloc(headLen)
      readSync(fd, headBuf, 0, headLen, 0)
      const rawHead = headBuf.toString('utf8')
      const lastNl = rawHead.lastIndexOf('\n')
      headText = lastNl >= 0 ? rawHead.slice(0, lastNl) : rawHead
    }

    const tailStart = Math.max(0, size - TAIL_BYTES)
    const tailLen = size - tailStart
    const tailBuf = Buffer.alloc(tailLen)
    readSync(fd, tailBuf, 0, tailLen, tailStart)
    const rawTail = tailBuf.toString('utf8')
    const firstNl = rawTail.indexOf('\n')
    const tailText = firstNl >= 0 ? rawTail.slice(firstNl + 1) : ''

    return { headText, tailText, isWholeFile: false }
  } catch {
    return null
  } finally {
    try {
      closeSync(fd)
    } catch {
      // Ignore close failures on read-only handles.
    }
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

function parseJsonObjectIfString(val: unknown): Record<string, unknown> | null {
  if (isPlainRecord(val)) return val
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (isPlainRecord(parsed)) return parsed
      } catch {
        return null
      }
    }
  }
  return null
}

function isEditToolName(tool: string): boolean {
  const norm = tool.trim().toLowerCase()
  if (!norm) return false
  if (EDIT_TOOL_NAMES.has(norm)) return true
  return (
    norm.endsWith('_edit') ||
    norm.endsWith('_write') ||
    norm.endsWith('_patch') ||
    norm.includes('apply_patch')
  )
}

function isShellToolName(tool: string): boolean {
  const norm = tool.trim().toLowerCase()
  if (!norm) return false
  if (SHELL_TOOL_NAMES.has(norm)) return true
  return norm.includes('bash') || norm.includes('terminal') || norm.includes('shell')
}

function isTestToolName(tool: string): boolean {
  const norm = tool.trim().toLowerCase()
  return norm === 'test' || norm === 'run_tests' || norm.includes('pytest') || norm.includes('vitest')
}

function isReadToolName(tool: string): boolean {
  const norm = tool.trim().toLowerCase()
  if (!norm) return false
  if (READ_TOOL_NAMES.has(norm)) return true
  return (
    norm.endsWith('_read') ||
    norm.endsWith('_grep') ||
    norm.endsWith('_glob') ||
    norm.endsWith('_search') ||
    norm.endsWith('_view')
  )
}

function formatPathForAnchor(rawPath: string): string | null {
  const sanitized = sanitizeAnchorText(rawPath, 260)
  if (!sanitized) return null
  const normalized = sanitized.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!normalized || normalized === '/dev/null') return null
  if (normalized.length <= 48) return normalized
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length >= 4) {
    return parts.slice(-3).join('/')
  }
  return truncateCleanly(normalized, 64)
}

function extractPathsFromPatchText(text: string): string[] {
  const found: string[] = []
  for (const line of text.replace(/\r\n|\r/g, '\n').split('\n')) {
    const applyPatchMatch = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/i.exec(line)
    if (applyPatchMatch && applyPatchMatch[1]) {
      found.push(applyPatchMatch[1])
      continue
    }
    const unifiedDiffMatch = /^\+\+\+\s+(?:b\/)?([^\t\s]+)(?:\s|$)/.exec(line)
    if (unifiedDiffMatch && unifiedDiffMatch[1] && unifiedDiffMatch[1] !== '/dev/null') {
      found.push(unifiedDiffMatch[1])
    }
  }
  return found
}

function extractEditPathsFromToolInput(tool: string, input: unknown): string[] {
  if (!isEditToolName(tool)) return []
  const paths: string[] = []
  const obj = parseJsonObjectIfString(input)
  if (!obj) {
    if (typeof input === 'string') {
      paths.push(...extractPathsFromPatchText(input))
    }
    return paths
  }

  for (const key of ['file_path', 'path', 'filePath', 'notebook_path', 'target_file', 'TargetFile', 'filename', 'file']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) {
      paths.push(val.trim())
    }
  }

  for (const patchKey of ['patch', 'diff', 'input', 'patchText', 'patch_text']) {
    const val = obj[patchKey]
    if (typeof val === 'string' && val.includes('\n')) {
      paths.push(...extractPathsFromPatchText(val))
    }
  }

  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (typeof item === 'string' && item.trim()) {
        paths.push(item.trim())
      } else if (isPlainRecord(item)) {
        const p = item.path ?? item.file_path ?? item.filePath
        if (typeof p === 'string' && p.trim()) paths.push(p.trim())
      }
    }
  }
  return paths
}

function extractCommandFromToolInput(tool: string, input: unknown): string | null {
  if (!isShellToolName(tool) && !isTestToolName(tool)) return null
  const obj = parseJsonObjectIfString(input)
  if (!obj) {
    if (typeof input === 'string') {
      const trimmed = input.trim()
      return trimmed || null
    }
    return null
  }
  for (const key of ['command', 'cmd', 'CommandLine', 'script']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return null
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
    } else if (isPlainRecord(block)) {
      if (typeof block.text === 'string') {
        parts.push(block.text)
      } else if (typeof block.content === 'string') {
        parts.push(block.content)
      }
    }
  }
  return parts.join('\n')
}

function inspectErrorOutput(
  output: unknown,
  explicitError = false,
  allowTextHeuristics = true
): { failed: boolean; errorSnippet: string | null } {
  let failed = explicitError
  let text = ''

  if (typeof output === 'string') {
    text = output
  } else if (Array.isArray(output)) {
    text = extractTextFromContent(output)
  } else if (isPlainRecord(output)) {
    const exitCode =
      typeof output.exitCode === 'number'
        ? output.exitCode
        : typeof output.exit_code === 'number'
          ? output.exit_code
          : typeof output.code === 'number'
            ? output.code
            : null
    if (exitCode !== null && exitCode !== 0) failed = true
    if (output.isError === true || output.is_error === true || output.ok === false) failed = true
    const status = typeof output.status === 'string' ? output.status.toLowerCase() : ''
    if (status === 'error' || status === 'failed' || status === 'failure') failed = true

    const parts: string[] = []
    for (const key of ['stderr', 'error', 'message', 'output', 'stdout', 'text', 'content']) {
      const val = output[key]
      if (typeof val === 'string' && val.trim()) parts.push(val)
      else if (Array.isArray(val)) {
        const extracted = extractTextFromContent(val)
        if (extracted.trim()) parts.push(extracted)
      }
    }
    text = parts.join('\n')
  }

  if (!failed && allowTextHeuristics && text) {
    if (NONZERO_EXIT_RE.test(text)) {
      failed = true
    } else if (ERROR_BANNER_RE.test(text) && !PASSING_SUMMARY_ONLY_RE.test(text)) {
      failed = true
    }
  }

  if (!failed) return { failed: false, errorSnippet: null }

  const lines = text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n|\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  let chosen = ''
  for (const line of lines) {
    if (ERROR_LINE_HINT_RE.test(line)) {
      chosen = line
      break
    }
  }
  if (!chosen && lines.length > 0) {
    chosen = lines[0]
  }

  const snippet = chosen ? sanitizeAnchorText(chosen, MAX_ERROR_SNIPPET_CHARS) : null
  return { failed: true, errorSnippet: snippet || null }
}

interface ParsedToolCallMeta {
  tool: string
  command: string | null
  filePath: string | null
  isTestOrBuild: boolean
}

interface ParsedTranscriptSlice {
  userTexts: string[]
  modifiedFiles: string[]
  latestTestState: string | null
  failedApproaches: string[]
}

function parseRecordsFromText(text: string): Record<string, unknown>[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  // Whole-file JSON (Hermes / Gemini `{ messages: [...] }` or top-level array `[...]`).
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.filter(isPlainRecord)
      }
      if (isPlainRecord(parsed)) {
        if (Array.isArray(parsed.messages)) {
          return parsed.messages.filter(isPlainRecord)
        }
        if (Array.isArray(parsed.conversation)) {
          return parsed.conversation.filter(isPlainRecord)
        }
        // Single-line JSONL record falls through cleanly as a 1-element array.
        return [parsed]
      }
    } catch {
      // Multi-line JSONL; parse line by line below.
    }
  }

  const records: Record<string, unknown>[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    try {
      const obj = JSON.parse(line) as unknown
      if (isPlainRecord(obj)) records.push(obj)
    } catch {
      // Ignore malformed or truncated lines.
    }
  }
  return records
}

function recordRecentUnique(list: string[], item: string, maxItems: number): void {
  const key = normalizeDedupKey(item)
  if (!key) return
  const existingIdx = list.findIndex((existing) => normalizeDedupKey(existing) === key)
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1)
  }
  list.push(item)
  while (list.length > maxItems) {
    list.shift()
  }
}

function recordRecentUniquePath(list: string[], filePath: string, maxItems: number): void {
  const formatted = formatPathForAnchor(filePath)
  if (!formatted) return
  const normKey = formatted.toLowerCase()
  const existingIdx = list.findIndex((existing) => existing.toLowerCase() === normKey)
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1)
  }
  list.push(formatted)
  while (list.length > maxItems) {
    list.shift()
  }
}

function formatCommandSummary(command: string): string {
  return sanitizeAnchorText(command, 70)
}

function formatFailureSummary(
  tool: string,
  command: string | null,
  filePath: string | null,
  errorSnippet: string | null
): string | null {
  const err = errorSnippet ? sanitizeAnchorText(errorSnippet, MAX_ERROR_SNIPPET_CHARS) : ''
  if (command) {
    const cmd = formatCommandSummary(command)
    if (!cmd) return err || null
    return err ? sanitizeAnchorText(`${cmd}: ${err}`, MAX_ERROR_STATE_CHARS) : cmd
  }
  if (filePath) {
    const p = formatPathForAnchor(filePath)
    if (p && err) return sanitizeAnchorText(`${tool} ${p}: ${err}`, MAX_ERROR_STATE_CHARS)
    if (p) return sanitizeAnchorText(`${tool} ${p} failed`, MAX_ERROR_STATE_CHARS)
  }
  if (err) return sanitizeAnchorText(`${tool}: ${err}`, MAX_ERROR_STATE_CHARS)
  return null
}

function isSubstantiveUserMessage(raw: string): string | null {
  const stripped = stripSystemEnvelopes(raw).trim()
  if (!stripped || SLASH_COMMAND_RE.test(stripped)) return null
  const clean = sanitizeAnchorText(stripped, MAX_OBJECTIVE_CHARS)
  if (clean.length < 4 || TRIVIAL_ACK_RE.test(clean)) return null
  return clean
}

function parseTranscriptSlice(text: string): ParsedTranscriptSlice {
  const records = parseRecordsFromText(text)
  const userTexts: string[] = []
  const modifiedFiles: string[] = []
  const failedApproaches: string[] = []
  const pendingCalls = new Map<string, ParsedToolCallMeta>()
  let latestTestState: string | null = null

  const registerToolCall = (callId: string | null, toolName: string, input: unknown): void => {
    const tool = toolName.trim()
    if (!tool) return
    const editPaths = extractEditPathsFromToolInput(tool, input)
    for (const p of editPaths) {
      recordRecentUniquePath(modifiedFiles, p, MAX_MODIFIED_FILES)
    }
    const command = extractCommandFromToolInput(tool, input)
    const isTestOrBuild = isTestToolName(tool) || (command !== null && TEST_OR_BUILD_CMD_RE.test(command))
    if (callId) {
      pendingCalls.set(callId, {
        tool,
        command,
        filePath: editPaths[0] ?? null,
        isTestOrBuild
      })
    }
  }

  const registerToolResult = (
    callId: string | null,
    fallbackTool: string | null,
    output: unknown,
    explicitError: boolean
  ): void => {
    const meta = callId ? pendingCalls.get(callId) : undefined
    const tool = meta?.tool ?? fallbackTool ?? 'tool'
    const command = meta?.command ?? null
    const filePath = meta?.filePath ?? null
    const isTestOrBuild = meta?.isTestOrBuild ?? isTestToolName(tool)
    const isReadTool = isReadToolName(tool)
    // Never regex-scan read-only tool outputs (or orphaned tool_results with unknown tool)
    // for error banners — reading test/source files containing `AssertionError`/`FAIL:` must
    // not fabricate unresolved failures unless explicit error flags are set.
    const allowTextHeuristics = !isReadTool && (meta !== undefined || fallbackTool !== null)
    const inspected = inspectErrorOutput(output, explicitError, allowTextHeuristics)

    if (inspected.failed) {
      const failSummary = formatFailureSummary(tool, command, filePath, inspected.errorSnippet)
      if (failSummary) {
        if (!isReadTool) {
          recordRecentUnique(failedApproaches, failSummary, MAX_FAILED_APPROACHES)
        }
        if (isTestOrBuild || isShellToolName(tool) || !latestTestState) {
          latestTestState = sanitizeAnchorText(`FAIL: ${failSummary}`, MAX_ERROR_STATE_CHARS)
        }
      }
    } else if (isTestOrBuild && command) {
      const cmdSummary = formatCommandSummary(command)
      if (cmdSummary) {
        latestTestState = sanitizeAnchorText(`PASS: ${cmdSummary}`, MAX_ERROR_STATE_CHARS)
      }
    }
  }

  for (const obj of records) {
    const topType = typeof obj.type === 'string' ? obj.type.toLowerCase() : ''

    // Skip compaction boundaries, summaries, metadata, and sidechain records.
    if (
      topType === 'compaction' ||
      topType === 'summary' ||
      topType === 'compact_boundary' ||
      topType === 'microcompact_boundary' ||
      obj.isCompactSummary === true ||
      obj.isMeta === true ||
      obj.isSidechain === true ||
      obj.isVisibleInTranscriptOnly === true
    ) {
      continue
    }

    const msg = isPlainRecord(obj.message) ? obj.message : obj
    const role = typeof msg.role === 'string' ? msg.role.toLowerCase() : ''

    // Skip synthetic Claude records.
    if (msg.model === '<synthetic>') continue

    // 1) Tool result standalone records (OMP/Pi `role: 'toolResult'`, Hermes/OpenAI `role: 'tool'`).
    if (role === 'toolresult' || role === 'tool' || topType === 'tool_result') {
      const callId =
        typeof msg.toolCallId === 'string'
          ? msg.toolCallId
          : typeof msg.tool_call_id === 'string'
            ? msg.tool_call_id
            : typeof msg.tool_use_id === 'string'
              ? msg.tool_use_id
              : null
      const toolName =
        typeof msg.toolName === 'string'
          ? msg.toolName
          : typeof msg.name === 'string'
            ? msg.name
            : null
      const explicitError = msg.isError === true || msg.is_error === true
      registerToolResult(callId, toolName, msg.content ?? msg.output ?? msg.result, explicitError)
      continue
    }

    // 2) Authenticated user turns (Claude, OMP/Pi, Hermes).
    if (role === 'user' && topType !== 'system' && topType !== 'assistant') {
      const content = msg.content
      if (typeof content === 'string') {
        if (obj.toolUseResult === undefined) {
          userTexts.push(content)
        }
      } else if (Array.isArray(content)) {
        let hasToolResult = false
        const textChunks: string[] = []
        for (const block of content) {
          if (!isPlainRecord(block)) continue
          const blockType = typeof block.type === 'string' ? block.type.toLowerCase() : ''
          if (blockType === 'tool_result' || blockType === 'toolresult') {
            hasToolResult = true
            const callId =
              typeof block.tool_use_id === 'string'
                ? block.tool_use_id
                : typeof block.toolCallId === 'string'
                  ? block.toolCallId
                  : null
            const explicitError = block.is_error === true || block.isError === true
            registerToolResult(callId, null, block.content ?? block.output, explicitError)
          } else if (blockType === 'text' && typeof block.text === 'string') {
            textChunks.push(block.text)
          }
        }
        // SECURITY INVARIANT: Never treat a tool-result carrier turn as authenticated user prose.
        if (!hasToolResult && obj.toolUseResult === undefined && textChunks.length > 0) {
          userTexts.push(textChunks.join('\n'))
        }
      }
      continue
    }

    // 3) Assistant turns: inspect tool calls ONLY (NEVER extract user constraints/objectives).
    if (role === 'assistant' || topType === 'assistant') {
      const content = msg.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isPlainRecord(block)) continue
          const blockType = typeof block.type === 'string' ? block.type.toLowerCase() : ''
          if (blockType === 'tool_use' || blockType === 'toolcall' || blockType === 'function_call') {
            const name =
              typeof block.name === 'string'
                ? block.name
                : typeof block.toolName === 'string'
                  ? block.toolName
                  : ''
            const id =
              typeof block.id === 'string'
                ? block.id
                : typeof block.call_id === 'string'
                  ? block.call_id
                  : null
            const input = block.input ?? block.arguments
            registerToolCall(id, name, input)
          }
        }
      }

      // OpenAI / Hermes `tool_calls` array format.
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!isPlainRecord(tc)) continue
          const id = typeof tc.id === 'string' ? tc.id : null
          const fn = isPlainRecord(tc.function) ? tc.function : null
          const name =
            (fn && typeof fn.name === 'string' ? fn.name : null) ??
            (typeof tc.name === 'string' ? tc.name : '')
          const args = fn ? fn.arguments : tc.arguments ?? tc.input
          registerToolCall(id, name, args)
        }
      }
    }
  }

  return {
    userTexts,
    modifiedFiles,
    latestTestState,
    failedApproaches
  }
}

function pickSubstantiveObjective(userTexts: readonly string[], fromEnd: boolean): string | null {
  if (fromEnd) {
    for (let i = userTexts.length - 1; i >= 0; i -= 1) {
      const candidate = isSubstantiveUserMessage(userTexts[i])
      if (candidate) return candidate
    }
    return null
  }
  for (let i = 0; i < userTexts.length; i += 1) {
    const candidate = isSubstantiveUserMessage(userTexts[i])
    if (candidate) return candidate
  }
  return null
}

/**
 * Extracts provenance-isolated anchors from a session's transcript (128 KiB head + 512 KiB tail)
 * merged with live `agent.tool.after` signals and pre-Compaction-#1 canonical anchors.
 * Gracefully degrades to live-only anchors when `transcriptPath` is missing, unreadable, or SQLite.
 */
export function extractTranscriptAnchors(opts: ExtractTranscriptAnchorsOptions = {}): ExtractedAnchors {
  const existing = opts.existingCanonical ?? null
  const hasExistingCanonical =
    existing !== null &&
    (Boolean(existing.canonicalGoal && existing.canonicalGoal.trim()) ||
      (Array.isArray(existing.canonicalConstraints) && existing.canonicalConstraints.length > 0))

  const useRawTextOverride = opts.headText !== undefined || opts.tailText !== undefined

  let headText = ''
  let tailText = ''
  let isWholeFile = false
  let usableTranscriptPath: string | null = null

  if (useRawTextOverride) {
    headText = typeof opts.headText === 'string' ? opts.headText : ''
    tailText = typeof opts.tailText === 'string' ? opts.tailText : ''
    if (!tailText && headText) {
      tailText = headText
      isWholeFile = true
    } else if (!headText && tailText) {
      headText = tailText
      isWholeFile = true
    }
    if (typeof opts.transcriptPath === 'string' && opts.transcriptPath.trim()) {
      const p = sanitizeAnchorText(opts.transcriptPath, 260)
      usableTranscriptPath = p && !SQLITE_EXTENSIONS.has(extname(p).toLowerCase()) ? p : null
    }
  } else if (typeof opts.transcriptPath === 'string' && opts.transcriptPath.trim()) {
    const diskRead = readTranscriptHeadAndTail(opts.transcriptPath.trim(), !hasExistingCanonical)
    if (diskRead) {
      headText = diskRead.headText
      tailText = diskRead.tailText
      isWholeFile = diskRead.isWholeFile
      const cleanPath = sanitizeAnchorText(opts.transcriptPath.trim(), 260)
      usableTranscriptPath = cleanPath || null
    }
  }

  const tailSlice = parseTranscriptSlice(tailText)
  const headSlice =
    !hasExistingCanonical && headText
      ? isWholeFile
        ? tailSlice
        : parseTranscriptSlice(headText)
      : null

  // Capture or preserve pre-Compaction-#1 canonical goal & constraints ("Never compact a compaction").
  let canonicalGoal: string | null = null
  let canonicalConstraints: string[] = []

  if (existing && existing.canonicalGoal && existing.canonicalGoal.trim()) {
    canonicalGoal = sanitizeAnchorText(existing.canonicalGoal, MAX_OBJECTIVE_CHARS) || null
  }
  if (existing && Array.isArray(existing.canonicalConstraints) && existing.canonicalConstraints.length > 0) {
    canonicalConstraints = mergeConstraintLists(existing.canonicalConstraints, [], 4, 240)
  }

  if (headSlice) {
    const initialUserTexts = headSlice.userTexts.slice(0, MAX_CANONICAL_USER_TURNS)
    if (!canonicalGoal) {
      canonicalGoal = pickSubstantiveObjective(initialUserTexts, false) ?? pickSubstantiveObjective(headSlice.userTexts, false)
    }
    if (canonicalConstraints.length === 0) {
      canonicalConstraints = extractUserConstraints(initialUserTexts, 4, 240)
    }
  }

  const tailConstraints = extractUserConstraints(tailSlice.userTexts, 4, 240)
  const userConstraints = mergeConstraintLists(canonicalConstraints, tailConstraints, 4, 240)

  const modifiedFiles = [...tailSlice.modifiedFiles]
  let testAndErrorState: string | null = tailSlice.latestTestState
  const failedApproaches = [...tailSlice.failedApproaches]

  // Merge live tool signals (most recent state wins recency).
  if (Array.isArray(opts.liveToolSignals)) {
    for (const sig of opts.liveToolSignals) {
      if (!sig || typeof sig.tool !== 'string') continue
      const tool = sig.tool.trim()
      if (!tool) continue

      if (isEditToolName(tool) && typeof sig.filePath === 'string' && sig.filePath.trim()) {
        recordRecentUniquePath(modifiedFiles, sig.filePath.trim(), MAX_MODIFIED_FILES)
      }

      const cmd = typeof sig.command === 'string' && sig.command.trim() ? sig.command.trim() : null
      const isTestOrBuild = isTestToolName(tool) || (cmd !== null && TEST_OR_BUILD_CMD_RE.test(cmd))

      if (sig.failed === true) {
        const failSummary = formatFailureSummary(
          tool,
          cmd,
          typeof sig.filePath === 'string' ? sig.filePath : null,
          typeof sig.errorSnippet === 'string' ? sig.errorSnippet : null
        )
        if (failSummary) {
          if (!isReadToolName(tool)) {
            recordRecentUnique(failedApproaches, failSummary, MAX_FAILED_APPROACHES)
          }
          if (isTestOrBuild || isShellToolName(tool) || !testAndErrorState) {
            testAndErrorState = sanitizeAnchorText(`FAIL: ${failSummary}`, MAX_ERROR_STATE_CHARS)
          }
        }
      } else if (isTestOrBuild && cmd) {
        const cmdSummary = formatCommandSummary(cmd)
        if (cmdSummary) {
          testAndErrorState = sanitizeAnchorText(`PASS: ${cmdSummary}`, MAX_ERROR_STATE_CHARS)
        }
      }
    }
  }

  const activeObjective = pickSubstantiveObjective(tailSlice.userTexts, true) ?? canonicalGoal

  return {
    userConstraints,
    modifiedFiles,
    testAndErrorState,
    failedApproaches,
    activeObjective,
    transcriptPath: usableTranscriptPath,
    canonicalGoal,
    canonicalConstraints
  }
}

function buildErrorSlotText(
  testAndErrorState: string | null,
  failedApproaches: readonly string[],
  extraFailedSummary: string | null,
  maxChars: number,
  includeSecondaryApproaches: boolean
): string {
  const parts: string[] = []
  const seen = new Set<string>()

  const pushUnique = (raw: string | null | undefined): void => {
    if (!raw) return
    const clean = sanitizeAnchorText(raw, maxChars)
    if (!clean) return
    const key = normalizeDedupKey(clean)
    if (!key || seen.has(key)) return
    seen.add(key)
    parts.push(clean)
  }

  if (testAndErrorState) {
    const cleanState = sanitizeAnchorText(testAndErrorState, maxChars)
    if (cleanState) {
      if (/^PASS:/i.test(cleanState) && failedApproaches.length === 0 && !extraFailedSummary) {
        pushUnique(`none; latest ${cleanState}`)
      } else {
        pushUnique(cleanState)
      }
    }
  }

  if (extraFailedSummary) {
    pushUnique(extraFailedSummary)
  }

  if (includeSecondaryApproaches) {
    const extraDeadEnds: string[] = []
    for (const approach of failedApproaches) {
      const clean = sanitizeAnchorText(approach, 110)
      if (!clean) continue
      const key = normalizeDedupKey(clean)
      if (!key) continue
      // Avoid duplicating an error already embedded in testAndErrorState.
      const alreadyMentioned = parts.some((p) => normalizeDedupKey(p).includes(key))
      if (!alreadyMentioned && !seen.has(key)) {
        seen.add(key)
        extraDeadEnds.push(clean)
      }
    }
    if (extraDeadEnds.length > 0) {
      parts.push(`avoid retrying: ${extraDeadEnds.join(' | ')}`)
    }
  }

  if (parts.length === 0) return ''
  return sanitizeAnchorText(parts.join('; '), maxChars)
}

interface FocusSlotPieces {
  rules: string
  files: string
  errors: string
  grounding: string
  logPath: string
  goal: string
}

function assembleFocusCommand(prefix: string, pieces: FocusSlotPieces, isHermes: boolean): string {
  const ordered: string[] = []
  if (pieces.rules) ordered.push(`Rules [verbatim]: ${pieces.rules}`)
  if (pieces.files) ordered.push(`Edited files: ${pieces.files}`)
  if (pieces.errors) ordered.push(`Unresolved errors/tests (do NOT mark solved): ${pieces.errors}`)
  if (pieces.grounding) ordered.push(pieces.grounding)
  if (pieces.logPath) ordered.push(`Full log: ${pieces.logPath}`)
  if (pieces.goal) ordered.push(`Active goal: ${pieces.goal}`)

  const numberedBody = ordered.map((slot, idx) => `(${idx + 1}) ${slot}`).join('; ')
  const cleanBody = isHermes ? sanitizeHermesFocusText(numberedBody) : numberedBody
  return `${prefix}${cleanBody}`.replace(/[\r\n]+/g, ' ').trim()
}

/**
 * Builds the PTY-safe single-line compact command for a session.
 *
 * Strictly returns `baseCommand` untouched when:
 * - `compactCommandSetting` is not `'auto'` (respects custom user override), OR
 * - `structuredFocusPrompt` is false, OR
 * - `agent` is NOT in `FOCUS_CAPABLE_AGENTS` (protects OpenCode, Codex, Grok, Gemini, etc.).
 *
 * When enabled on a focus-capable harness with at least one anchor, emits a single-line
 * `<= 1000`-char command with `"Preserve: "` prefix, Hermes flag sanitization, prominent
 * verbatim rules, and `Active goal` strictly last.
 */
export function buildFocusCompactCommand(opts: BuildFocusCompactCommandOptions): string {
  const safeBase =
    typeof opts.baseCommand === 'string'
      ? opts.baseCommand
          .replace(ANSI_ESCAPE_RE, '')
          .replace(CONTROL_AND_BIDI_RE, '')
          .replace(/[\r\n]+/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim()
      : ''
  const setting = typeof opts.compactCommandSetting === 'string' ? opts.compactCommandSetting.trim().toLowerCase() : ''

  if (setting !== 'auto') {
    return safeBase
  }
  if (!opts.structuredFocusPrompt || !isFocusCapableAgent(opts.agent)) {
    return safeBase
  }

  const agentKind = opts.agent.trim().toLowerCase()
  const isHermes = agentKind === 'hermes'
  const isOmpHandoff = agentKind === 'omp' && opts.ompUseBackgroundHandoff === true
  const hasHandoffToken = /\bhandoff$/i.test(safeBase)
  const ompBase = isOmpHandoff && !hasHandoffToken ? `${safeBase} handoff` : safeBase

  const cleanSlotValue = (val: string): string => {
    const cleaned = isHermes ? sanitizeHermesFocusText(val) : val.trim()
    return MEANINGFUL_TEXT_RE.test(cleaned) ? cleaned : ''
  }

  const cleanErrorInput = (val: string | null | undefined, maxChars: number): string | null => {
    if (typeof val !== 'string' || !val.trim()) return null
    const cleaned = cleanSlotValue(sanitizeAnchorText(val, maxChars))
    if (!cleaned || EMPTY_ERROR_PREFIX_RE.test(cleaned)) return null
    return cleaned
  }

  const mergedConstraints = mergeConstraintLists(
    opts.anchors.canonicalConstraints,
    opts.anchors.userConstraints,
    4,
    240
  )
    .map((c) => cleanSlotValue(c))
    .filter(Boolean)
  const rulesText = mergedConstraints.join('; ')

  const cleanFiles: string[] = []
  for (const file of opts.anchors.modifiedFiles) {
    if (typeof file === 'string') {
      const cleaned = cleanSlotValue(file)
      if (cleaned) recordRecentUniquePath(cleanFiles, cleaned, MAX_MODIFIED_FILES)
    }
  }

  const cleanTestState = cleanErrorInput(opts.anchors.testAndErrorState, MAX_ERROR_STATE_CHARS)
  const cleanFailedApproaches = Array.isArray(opts.anchors.failedApproaches)
    ? opts.anchors.failedApproaches
        .map((a) => cleanErrorInput(a, MAX_ERROR_SNIPPET_CHARS))
        .filter((a): a is string => a !== null)
    : []
  const extraFailed = cleanErrorInput(opts.extraFailedSummary, 140)

  const formatErrorSlot = (maxChars: number, includeSecondary: boolean): string => {
    const built = buildErrorSlotText(
      cleanTestState,
      includeSecondary ? cleanFailedApproaches : [],
      extraFailed,
      maxChars,
      includeSecondary
    )
    const finalVal = cleanSlotValue(built)
    return finalVal && !EMPTY_ERROR_PREFIX_RE.test(finalVal) ? finalVal : ''
  }

  const initialErrorText = formatErrorSlot(220, true)

  const cleanLogPath =
    typeof opts.anchors.transcriptPath === 'string' && opts.anchors.transcriptPath.trim()
      ? cleanSlotValue(sanitizeAnchorText(opts.anchors.transcriptPath.trim(), 240))
      : ''

  const rawGoal = opts.anchors.activeObjective ?? opts.anchors.canonicalGoal
  const goalText =
    typeof rawGoal === 'string' && rawGoal.trim()
      ? cleanSlotValue(sanitizeAnchorText(rawGoal, MAX_OBJECTIVE_CHARS))
      : ''

  // Empty-anchor fallback: bare command (or `/compact handoff` for OMP background handoff mode, without double-prefixing).
  if (!rulesText && cleanFiles.length === 0 && !initialErrorText && !goalText && !cleanLogPath) {
    return ompBase
  }

  const prefix = `${ompBase} Preserve: `
  const grounding = 'Ground decisions in observed tool output only'

  const pieces: FocusSlotPieces = {
    rules: rulesText,
    files: cleanFiles.join(', '),
    errors: initialErrorText,
    grounding,
    logPath: cleanLogPath,
    goal: goalText
  }

  let candidate = assembleFocusCommand(prefix, pieces, isHermes)
  if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate

  // Step 1: Trim secondary failed approaches and tighten error slot budget.
  if (pieces.errors) {
    pieces.errors = formatErrorSlot(140, false)
    candidate = assembleFocusCommand(prefix, pieces, isHermes)
    if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
  }

  // Step 2: Keep fewer most-recent modified files (4 -> 2).
  for (const maxFiles of [4, 2]) {
    if (cleanFiles.length > maxFiles) {
      pieces.files = cleanFiles.slice(-maxFiles).join(', ')
      candidate = assembleFocusCommand(prefix, pieces, isHermes)
      if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
    }
  }

  // Step 3: Tighten error slot further.
  if (pieces.errors) {
    pieces.errors = formatErrorSlot(90, false)
    candidate = assembleFocusCommand(prefix, pieces, isHermes)
    if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
  }

  // Step 4: Drop full log pointer rather than emitting a broken truncated path.
  if (pieces.logPath) {
    pieces.logPath = ''
    candidate = assembleFocusCommand(prefix, pieces, isHermes)
    if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
  }

  // Step 5: Drop edited files list before touching Rules or Active goal.
  if (pieces.files) {
    pieces.files = ''
    candidate = assembleFocusCommand(prefix, pieces, isHermes)
    if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
  }

  // Step 6: Drop error slot before touching Rules or Active goal.
  if (pieces.errors) {
    pieces.errors = ''
    candidate = assembleFocusCommand(prefix, pieces, isHermes)
    if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
  }

  // Step 7: Drop grounding reminder before touching Rules or Active goal.
  if (pieces.grounding) {
    pieces.grounding = ''
    candidate = assembleFocusCommand(prefix, pieces, isHermes)
    if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
  }

  // Step 8: Final budget guard keeping both Rules and Active goal intact within <= 1000 chars.
  const overhead = prefix.length + 52
  const avail = Math.max(40, MAX_FOCUS_COMMAND_CHARS - overhead)
  if (pieces.rules && pieces.goal) {
    const goalBudget = Math.min(pieces.goal.length, Math.max(40, Math.floor(avail * 0.4)))
    const rulesBudget = Math.max(40, avail - goalBudget)
    pieces.rules = truncateCleanly(pieces.rules, rulesBudget)
    pieces.goal = truncateCleanly(pieces.goal, goalBudget)
  } else if (pieces.rules) {
    pieces.rules = truncateCleanly(pieces.rules, avail)
  } else if (pieces.goal) {
    pieces.goal = truncateCleanly(pieces.goal, avail)
  }

  candidate = assembleFocusCommand(prefix, pieces, isHermes)
  if (candidate.length <= MAX_FOCUS_COMMAND_CHARS) return candidate
  return truncateCleanly(candidate, MAX_FOCUS_COMMAND_CHARS)
}

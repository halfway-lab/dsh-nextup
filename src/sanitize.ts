/**
 * Transcript redaction, suggestion sanitization, and semantic output
 * filtering for the nextup auxiliary call: nothing that reaches the
 * model carries secret-shaped text, and nothing the model returns can inject
 * terminal control into the web composer or read as meta-text instead of a
 * real next prompt. Pure functions, exported for direct unit coverage.
 * @module dsh-nextup/sanitize
 */

/** One secret-shaped pattern and its replacement label (or group-preserving replacer). */
interface SecretPattern {
  readonly pattern: RegExp
  readonly label: string
  readonly replace?: (match: string, groups: readonly (string | undefined)[]) => string
}

/** A key ending in a credential word, optionally namespace-prefixed/suffixed. */
const SECRET_KEY = '[A-Za-z0-9_.-]*(?:authorization|token|secret|password|passwd|passphrase|credential|api[_-]?key)[A-Za-z0-9_.-]*'

/** Whole-text placeholder for retained user/assistant transcript text with an unclosed credential quote. */
export const TEXT_WITHHELD = '<text withheld: unclosed quote>'
/** Whole-excerpt placeholder for tool input/output details with an unclosed credential quote. */
export const TOOL_DETAIL_WITHHELD = '<tool detail withheld: unclosed quote>'
/** Replacement marker for generic credential values. */
export const SECRET_TOKEN_PLACEHOLDER = '<secret-token>'

/** Common credential shapes masked before the transcript reaches the model. */
const SECRET_PATTERNS: readonly SecretPattern[] = [
  // AWS access key ids.
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, label: '<aws-access-key-id>' },
  // OpenAI-style sk- tokens.
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, label: SECRET_TOKEN_PLACEHOLDER },
  // GitHub fine-grained and classic tokens.
  { pattern: /\bgh[opsu]_[A-Za-z0-9]{36,}\b/g, label: '<github-token>' },
  // Slack xox- tokens.
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, label: '<slack-token>' },
  // Compact JWTs (three dot-separated base64url segments).
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, label: '<jwt>' },
  // Stripe restricted keys.
  { pattern: /\brk_(live|test)_[A-Za-z0-9]{16,}\b/g, label: '<stripe-key>' },
  // CLI flags with whitespace-separated secret values: --token VALUE / --password VALUE.
  {
    pattern: /(?<![A-Za-z0-9_.-])(--?[A-Za-z0-9-]*(?:token|secret|password|passwd|passphrase|credential|api[_-]?key)\b\s+)(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s"',;&]+)/gi,
    label: SECRET_TOKEN_PLACEHOLDER,
    replace: (_match, groups) => `${groups[0] ?? ''}${SECRET_TOKEN_PLACEHOLDER}`,
  },
  // Credentials embedded in URLs: scheme://user:password@host.
  {
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi,
    label: SECRET_TOKEN_PLACEHOLDER,
    replace: (_match, groups) => `${groups[0] ?? ''}${SECRET_TOKEN_PLACEHOLDER}${groups[2] ?? ''}`,
  },
]

/** Key + assignment operator (`=` or `:`), allowing quoted/escaped JSON keys. */
const ASSIGNMENT_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_.-])(${SECRET_KEY})((?:\\\\?["'])?[ \\t]*[:=][ \\t]*)`,
  'gi',
)
/** Authorization scheme token kept in front of the redacted value. */
const AUTHORIZATION_SCHEME = /^(?:Bearer|Basic|Token|Digest|ApiKey)[ \t]+/i

/** Whether a character opens a quoted shell/JSON string. */
function isQuoteChar(char: string): boolean {
  return char === '"' || char === "'" || char === '`'
}

/** Index just past a quoted value that may span lines or contain escapes, or -1 if unclosed. */
function skipQuotedValue(text: string, quoteIndex: number): number {
  const quote = text[quoteIndex]
  let index = quoteIndex + 1
  while (index < text.length) {
    const char = text[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === quote) return index + 1
    index += 1
  }
  return -1
}

/**
 * Index just past a JSON-escaped quoted value (opening sequence `\\""` or
 * `\\'`), as found inside raw tool-call argument JSON. The closing escaped
 * quote is the next same quote preceded by a single backslash; longer
 * backslash runs are escaped content (e.g. JSON-encoded shell escapes).
 * Returns -1 when the quote never closes.
 */
function skipJsonEscapedQuotedValue(text: string, start: number): number {
  const quote = text[start + 1]
  let index = start + 2
  while (index < text.length) {
    if (text[index] === '\\' && text[index + 1] === quote) {
      let backslashes = 0
      let cursor = index
      while (cursor >= 0 && text[cursor] === '\\') {
        backslashes += 1
        cursor -= 1
      }
      if (backslashes === 1) return index + 2
      index += 2
      continue
    }
    index += 1
  }
  return -1
}

/** Index just past a `$(...)` command substitution, honoring nested parens/quotes, or -1 if unclosed. */
function skipCommandSubstitution(text: string, parenIndex: number): number {
  let depth = 1
  let index = parenIndex + 1
  while (index < text.length) {
    const char = text[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char !== undefined && isQuoteChar(char)) {
      const quotedEnd = skipQuotedValue(text, index)
      if (quotedEnd === -1) return -1
      index = quotedEnd
      continue
    }
    if (char === '(') depth += 1
    if (char === ')') {
      depth -= 1
      if (depth === 0) return index + 1
    }
    index += 1
  }
  return -1
}

/** Result of parsing one assignment value: where it ends and whether a quote stayed open. */
interface AssignmentValueScan {
  readonly end: number
  readonly unclosedQuote: boolean
}

/**
 * End index of one shell/JSON assignment value starting at `start`. Handles
 * quoted strings (single/double/backtick, including newlines and escaped
 * quotes), `$(...)` substitutions, and unquoted words with backslash escapes
 * or line continuations. Stops at shell word delimiters.
 */
function assignmentValueEnd(text: string, start: number): AssignmentValueScan {
  const first = text[start]
  if (first === undefined) return { end: start, unclosedQuote: false }
  let quoteIndex = -1
  if (first === '\\' && start + 1 < text.length && isQuoteChar(text[start + 1] ?? '')) {
    const end = skipJsonEscapedQuotedValue(text, start)
    return end === -1
      ? { end: text.length, unclosedQuote: true }
      : { end, unclosedQuote: false }
  }
  if (isQuoteChar(first)) {
    quoteIndex = start
  } else if (first === '$' && start + 1 < text.length && isQuoteChar(text[start + 1] ?? '')) {
    quoteIndex = start + 1
  }
  if (quoteIndex >= 0) {
    const end = skipQuotedValue(text, quoteIndex)
    return end === -1
      ? { end: text.length, unclosedQuote: true }
      : { end, unclosedQuote: false }
  }
  if (first === '$' && text[start + 1] === '(') {
    const end = skipCommandSubstitution(text, start + 1)
    return end === -1
      ? { end: text.length, unclosedQuote: true }
      : { end, unclosedQuote: false }
  }
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '$' && text[index + 1] === '(') {
      const substitutionEnd = skipCommandSubstitution(text, index + 1)
      if (substitutionEnd === -1) return { end: text.length, unclosedQuote: true }
      index = substitutionEnd
      continue
    }
    if (char === undefined || /[\s;|&<>),\]}'"`]/.test(char)) break
    index += 1
  }
  return { end: index, unclosedQuote: false }
}

/**
 * Redact credential assignments using parse-style grouping: locate a
 * credential key + separator, then consume the whole value (`export
 * DB_PASSWORD="..."`, multiline quoted blocks, continuations, substitutions).
 * The key, separator, and Authorization scheme are preserved.
 */
function redactCredentialAssignments(text: string): { readonly text: string; readonly unclosedQuote: boolean } {
  ASSIGNMENT_PATTERN.lastIndex = 0
  let out = ''
  let cursor = 0
  let unclosedQuote = false
  let match: RegExpExecArray | null
  while ((match = ASSIGNMENT_PATTERN.exec(text)) !== null) {
    const key = match[1] ?? ''
    let valueStart = match.index + match[0].length
    let prefixEnd = valueStart
    if (key.toLowerCase() === 'authorization') {
      const scheme = AUTHORIZATION_SCHEME.exec(text.slice(valueStart))
      if (scheme !== null) {
        valueStart += scheme[0].length
        prefixEnd = valueStart
      }
    }
    const first = text[valueStart]
    if (first === undefined || first === '\n' || first === '\r') continue
    const value = assignmentValueEnd(text, valueStart)
    if (value.unclosedQuote) unclosedQuote = true
    if (value.end <= valueStart) {
      ASSIGNMENT_PATTERN.lastIndex = valueStart + 1
      continue
    }
    out += text.slice(cursor, prefixEnd) + SECRET_TOKEN_PLACEHOLDER
    cursor = value.end
    ASSIGNMENT_PATTERN.lastIndex = value.end
  }
  return { text: out + text.slice(cursor), unclosedQuote }
}

/** Any `NAME=value` assignment, regardless of whether the name looks credential-like. */
const GENERIC_ASSIGNMENT_PATTERN = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)/g

/**
 * Detect assignments whose name did not match the credential-key regex but
 * whose value still has an unclosed quote. Such values are masked to the end
 * and reported through `unclosedQuote`, so fail-closed decisions do not rely
 * solely on variable-name regexes.
 */
function redactUnclosedGenericAssignments(text: string): { readonly text: string; readonly unclosedQuote: boolean } {
  GENERIC_ASSIGNMENT_PATTERN.lastIndex = 0
  let out = ''
  let cursor = 0
  let unclosedQuote = false
  let match: RegExpExecArray | null
  while ((match = GENERIC_ASSIGNMENT_PATTERN.exec(text)) !== null) {
    const valueStart = match.index + match[0].length
    const first = text[valueStart]
    if (first === undefined || first === '\n' || first === '\r') continue
    const value = assignmentValueEnd(text, valueStart)
    if (!value.unclosedQuote || value.end <= valueStart) {
      if (value.end > GENERIC_ASSIGNMENT_PATTERN.lastIndex) GENERIC_ASSIGNMENT_PATTERN.lastIndex = value.end
      continue
    }
    unclosedQuote = true
    out += text.slice(cursor, valueStart) + SECRET_TOKEN_PLACEHOLDER
    cursor = value.end
    GENERIC_ASSIGNMENT_PATTERN.lastIndex = value.end
  }
  return { text: out + text.slice(cursor), unclosedQuote }
}

/**
 * Mask secret-shaped substrings so the auxiliary model never receives them.
 * @param text - transcript text.
 * @returns the same text with every matched secret replaced by a label.
 */
export function redactSecretsWithStatus(text: string): { readonly text: string; readonly unclosedQuote: boolean } {
  let out = text
  for (const { pattern, label, replace } of SECRET_PATTERNS) {
    pattern.lastIndex = 0
    if (replace === undefined) {
      out = out.replace(pattern, label)
      continue
    }
    out = out.replace(pattern, (match: string, ...args: unknown[]) => {
      const groups = args.slice(0, -2) as (string | undefined)[]
      return replace(match, groups)
    })
  }
  const assignment = redactCredentialAssignments(out)
  const generic = redactUnclosedGenericAssignments(assignment.text)
  return { text: generic.text, unclosedQuote: assignment.unclosedQuote || generic.unclosedQuote }
}

/**
 * Mask secret-shaped substrings so the auxiliary model never receives them.
 * @param text - transcript text.
 * @returns the same text with every matched secret replaced by a label.
 */
export function redactSecrets(text: string): string {
  return redactSecretsWithStatus(text).text
}

/**
 * ANSI/OSC/CSI/DCS escape sequences: CSI `ESC[ ...`, OSC `ESC] ... (BEL|ESC\)`,
 * and the two-byte `ESC ( X` / `ESC # X` families.
 */
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-9;:]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[()][0-9A-Za-z]|#[0-9A-Za-z])/g

/** C0 controls (except tab/newline/CR), C1 controls, bidi overrides, and the chip placeholder. */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFFFC]/g

/** Fence delimiters the model may wrap the suggestion in. */
const FENCE_DELIMITER = /^(?:`{3,}|~{3,})[^\n]*\n?|\n?(?:`{3,}|~{3,})$/g

/** One matched pair of surrounding quotes (optionally after a colon/label), stripped by replace. */
const QUOTED_OUTER = /^(?:.*?:\s*)?(["'“”‘’])([\s\S]*?)\1$/u

/** Strip unpaired surrogate code units (an emoji's broken half cannot render). */
function stripLoneSurrogates(text: string): string {
  let out = ''
  for (const char of text) {
    const code = char.charCodeAt(0)
    if (code >= 0xd800 && code <= 0xdfff) continue
    out += char
  }
  return out
}

/**
 * Structurally clean one raw model output into composer-safe single-line
 * text, without the length cap: control sequences, lone surrogates, fences,
 * and surrounding quotes are stripped, and whitespace is collapsed.
 * @param text - raw model output.
 * @returns the cleaned single-line text.
 */
export function cleanSuggestion(text: string): string {
  let value = stripLoneSurrogates(text
    .replace(ESCAPE_SEQUENCE, '')
    .replace(CONTROL_CHARS, ''))
  value = value.trim()
  value = value.replace(FENCE_DELIMITER, '').trim()
  value = value.replace(QUOTED_OUTER, '$2').trim()
  // Collapse every whitespace run — including newlines — to one space.
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Sanitize one raw suggestion into composer-safe single-line text, truncating
 * to the visible-character cap.
 * @param text - raw model output.
 * @param maxChars - hard visible-character cap (code points).
 * @returns the sanitized text and whether it was truncated.
 */
export function sanitizeSuggestion(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  const value = cleanSuggestion(text)
  const truncated = Array.from(value).length > maxChars
  if (truncated) {
    return { text: Array.from(value).slice(0, maxChars).join(''), truncated }
  }
  return { text: value, truncated }
}

/**
 * Report whether `text` contains a CJK ideograph. CJK text has no spaces, so
 * word counts need this check; it also picks the suggestion language to match
 * the conversation.
 *
 * Covers the unified ideographs (U+4E00–U+9FFF) plus extension A
 * (U+3400–U+4DBF) and the CJK compatibility ideographs (U+F900–U+FAFF), so a
 * name or word drawn only from the rarer blocks still counts as Chinese rather
 * than being mistaken for a non-CJK message.
 * @param text - inspected text.
 * @returns true when any code point falls in a CJK ideograph range.
 */
export function hasCJK(text: string): boolean {
  for (const char of text) {
    const code = char.charCodeAt(0)
    if ((code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0xf900 && code <= 0xfaff)) return true
  }
  return false
}

/** Meta-text the model might emit instead of a suggestion ("stay silent"). */
const SILENCE_META = /\bsilence\b|\bstay silent\b|\bno more\b/i

/** Parenthesized or bracketed meta the model may wrap the whole reply in. */
const WRAPPED_META = /^\(.*\)$|^\[.*\]$/u

/** Two ASCII sentences; CJK sentence punctuation is not space-separated. */
const MULTIPLE_SENTENCE = /[.!?]\s+[A-Z]/

/** Markdown emphasis or a literal newline that survived sanitization. */
const FORMATTING = /[\n*]/

/** Evaluative filler the model should never offer as a next prompt. */
const EVALUATIVE_WORDS = [
  'thanks', 'thank you', 'looks good', 'sounds good', 'that works',
  'that worked', "that's all", 'nice', 'great', 'perfect',
  'makes sense', 'awesome', 'excellent',
]
const EVALUATIVE = new RegExp(
  `\\b(?:${EVALUATIVE_WORDS.join('|')})\\b|谢谢|感谢|不错|很好|很棒|太棒了|完美|没毛病`,
  'i',
)

/** Assistant-voice phrasing: the suggestion must read as the USER typing. */
const ASSISTANT_VOICE_PHRASES = [
  'let me', "i'll", "i've", "i'm", 'i can', 'i would', 'i think', 'i notice',
  "here's", 'here is', 'here are', "that's", 'this is', 'this will',
  'you can', 'you should', 'you could', 'sure,', 'of course', 'certainly',
  '我来', '我帮你', '我建议', '我可以', '让我', '这可以', '这里可以',
]
const ASSISTANT_VOICE = new RegExp(`^(?:${ASSISTANT_VOICE_PHRASES.join('|')})`, 'i')

/** Single-word suggestions only count as real next prompts when they are known user commands. */
const ALLOWED_SINGLE_WORDS: ReadonlySet<string> = new Set([
  // Affirmatives and common action commands.
  'yes', 'yeah', 'yep', 'yea', 'yup', 'sure', 'ok', 'okay',
  'push', 'commit', 'deploy', 'stop', 'continue', 'check', 'exit', 'quit', 'no',
  // Chinese equivalents.
  '继续', '好', '好的', '行', '可以', '提交', '推送', '停止', '退出', '完成', '检查', '部署', '测试', '运行',
])

function isAllowedSingleWord(lower: string): boolean {
  return ALLOWED_SINGLE_WORDS.has(lower) || lower.startsWith('/')
}

/**
 * Reject raw model output that is not a usable next prompt: meta-text
 * ("no suggestion", "stay silent"), evaluative filler, assistant-voice
 * phrasing, multi-sentence or over-long output, or formatting. Returns true
 * when the output should be treated as "no suggestion" instead of displayed.
 * @param text - sanitized, single-line model output.
 * @returns true when the suggestion should be dropped silently.
 */
export function shouldFilterSuggestion(text: string): boolean {
  const value = text.trim()
  if (value === '') return true
  const lower = value.toLowerCase()
  const wordCount = value.split(/\s+/).filter(Boolean).length

  // The model spells out the "stay silent" instruction instead of following it.
  if (lower === 'done'
    || lower === 'nothing found'
    || lower.startsWith('nothing to suggest')
    || lower.startsWith('no suggestion')
    || lower.startsWith('no follow-up')
    || SILENCE_META.test(lower)) {
    return true
  }
  // Meta wrapped in punctuation: (silence — ...), [no suggestion].
  if (WRAPPED_META.test(value)) return true
  // Error echo the model might pass through.
  if (lower.startsWith('api error:') || lower.startsWith('error:')) return true
  // Word-count bounds: more than 12 words is too verbose; single words are
  // only usable for known user commands. CJK has no separators, so it is
  // judged by code-point length instead.
  if (hasCJK(value)) {
    if (Array.from(value).length < 2 && !isAllowedSingleWord(lower)) return true
  } else {
    if (wordCount > 12) return true
    if (wordCount < 2 && !isAllowedSingleWord(lower)) return true
  }
  // Length, sentence, and formatting guards. The length guard is byte-based
  // so CJK suggestions (3 bytes per char) stay as concise as English ones.
  if (Buffer.byteLength(value, 'utf8') >= 100) return true
  if (MULTIPLE_SENTENCE.test(value)) return true
  if (FORMATTING.test(value)) return true
  if (EVALUATIVE.test(value)) return true
  if (ASSISTANT_VOICE.test(value)) return true
  return false
}

/**
 * Reject raw proactive (`P:`) candidate output that is not usable: meta-text
 * ("no suggestion", "stay silent"), error echoes, wrapped meta, or evaluative
 * filler. Unlike follow-up candidates this deliberately allows multi-sentence
 * rationale, assistant-style phrasing, and longer text (the visible cap still
 * applies later) so a concrete engineering step with a reason can pass.
 * @param text - cleaned single-line proactive candidate text.
 * @returns true when the candidate should be dropped silently.
 */
export function shouldFilterProactiveSuggestion(text: string): boolean {
  const value = text.trim()
  if (value === '') return true
  const lower = value.toLowerCase()
  if (lower === 'done'
    || lower === 'nothing found'
    || lower.startsWith('nothing to suggest')
    || lower.startsWith('no suggestion')
    || lower.startsWith('no follow-up')
    || SILENCE_META.test(lower)) {
    return true
  }
  if (WRAPPED_META.test(value)) return true
  if (lower.startsWith('api error:') || lower.startsWith('error:')) return true
  if (EVALUATIVE.test(value)) return true
  return false
}


/**
 * Shared fail-closed redaction helper: runs the credential redactor and
 * replaces the whole value with the caller's placeholder when a credential
 * quote is unclosed. Every path that retains model-visible text must go
 * through this instead of calling `redactSecrets` directly.
 */
export function withholdOnUnclosedQuote(text: string, placeholder: string): string {
  const redacted = redactSecretsWithStatus(text)
  return redacted.unclosedQuote ? placeholder : redacted.text
}

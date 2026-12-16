/**
 * DSH-independent work-snapshot entry point.
 *
 * This is the portable core the CLI and MCP adapters call: a plain snapshot of
 * recent transcript, optional task context, and real-user feedback summary
 * produces the same prompt contract as the in-harness plugin without importing
 * Cordis, DSH LLM/session types, or the host plugin.
 * @module dsh-nextup/standalone
 */

import { summarizeNextUpFeedback, type NextUpFeedbackSummary } from './feedback.ts'
import type { NextUpExposureRecord, NextUpFeedbackRecord } from './domain.ts'
import { finalCandidates, frameTranscript, suggestionLanguage, systemPrompt, type TranscriptPair } from './prompt.ts'
import { rankCandidates } from './browser/candidate-ranking.ts'
import type { NextUpCandidate } from './types.ts'
import { normalizeNextUpTaskContext } from './task-context.ts'
import { frameProgressLedger, nextUpProgressLedgerSchema, type NextUpProgressLedger } from './progress-ledger.ts'
import type {
  NextUpMode, NextUpSessionContext, NextUpTaskContext, NextUpToolActivityEntry,
} from './types.ts'

/** Default candidate cap for the standalone prompt surface. */
export const STANDALONE_DEFAULT_MAX_CANDIDATES = 3
/** Default visible-character cap for the standalone prompt surface. */
export const STANDALONE_DEFAULT_MAX_SUGGESTION_CHARS = 360

/**
 * Plain work snapshot consumed by the standalone CLI/MCP adapter.
 *
 * The fields mirror what the host plugin has at generation time, but no DSH
 * projection object is required. A caller can submit a recent transcript,
 * optional task-level plan context from any board, and aggregate feedback rows
 * from the host's own (exported) store.
 */
export interface NextUpStandaloneSnapshot {
  /** Recent user/assistant messages, oldest first. At least one is required. */
  readonly transcript: readonly TranscriptPair[]
  /** Optional bounded tool activity from the DSH projection; plain records. */
  readonly toolActivity?: readonly NextUpToolActivityEntry[]
  /** Optional [Goal]/[Plan Mode]/[Todo List] session context. */
  readonly context?: NextUpSessionContext
  /** Board task context; normalized, redacted and bounded before framing. */
  readonly taskContext?: unknown
  /** Real-user feedback rows; summarized into a descriptive calibration block. */
  readonly feedback?: readonly NextUpFeedbackRecord[]
  /** Per-candidate exposure rows (rank/category/leverage) used as the denominator. */
  readonly exposure?: readonly NextUpExposureRecord[]
  /** Optional durable board-progress ledger (host progress table record). */
  readonly progressLedger?: unknown
  /** Defaults to mixed. */
  readonly mode?: NextUpMode
  /** "auto" (default), "简体中文", or "English". */
  readonly language?: string
  /** Optional per-call cap, 1-5. Defaults to 3. */
  readonly maxCandidates?: number
  /** Optional per-candidate visible-character cap. Defaults to 360. */
  readonly maxSuggestionChars?: number
}

/** Prompt payload plus its resolved policy, ready for any text-completion backend. */
export interface NextUpStandalonePrompt {
  readonly system: string
  readonly user: string
  readonly language: string
  readonly mode: NextUpMode
  readonly maxCandidates: number
  readonly maxSuggestionChars: number
  readonly taskContext: NextUpTaskContext | undefined
  readonly feedbackSummary: NextUpFeedbackSummary | undefined
  readonly progressLedger: NextUpProgressLedger | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateMaxCandidates(value: number | undefined): number {
  if (value === undefined) return STANDALONE_DEFAULT_MAX_CANDIDATES
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    throw new Error('nextup: maxCandidates must be an integer between 1 and 5')
  }
  return value
}

function validateMaxChars(value: number | undefined): number {
  if (value === undefined) return STANDALONE_DEFAULT_MAX_SUGGESTION_CHARS
  if (!Number.isInteger(value) || value < 1) throw new Error('nextup: maxSuggestionChars must be a positive integer')
  return value
}

function validateTranscript(value: unknown): readonly TranscriptPair[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('nextup: standalone snapshot.transcript must be a non-empty array')
  }
  return value.map((pair, index) => {
    if (!isRecord(pair)
      || (pair.role !== 'user' && pair.role !== 'assistant')
      || typeof pair.text !== 'string') {
      throw new Error(`nextup: snapshot.transcript[${index}] must be { role: "user"|"assistant", text: string }`)
    }
    return { role: pair.role, text: pair.text }
  })
}

function validateLanguage(value: unknown): string | undefined {
  if (value === undefined || value === 'auto') return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error('nextup: language must be "auto", "简体中文", or "English"')
  return value
}

function validateProgressLedger(value: unknown): NextUpProgressLedger | undefined {
  if (value === undefined) return undefined
  const parsed = nextUpProgressLedgerSchema.safeParse(value)
  if (!parsed.success) throw new Error('nextup: snapshot.progressLedger is not a valid progress ledger')
  return parsed.data
}

function validateMode(value: unknown): NextUpMode {
  if (value === undefined) return 'mixed'
  if (value !== 'followup' && value !== 'mixed') throw new Error('nextup: mode must be "followup" or "mixed"')
  return value
}

/**
 * Turn feedback and exposure rows into a bounded descriptive calibration
 * block. accepted/exposed uses the logged candidate denominator; explicit
 * worth_it is self-selected and still has no exposure denominator. Neither is
 * causal evidence.
 */
export function frameFeedbackCalibration(summary: NextUpFeedbackSummary): string | undefined {
  if (summary.rows === 0 && summary.exposure.exposed === 0) return undefined
  const lines = [
    '[Feedback Calibration]',
    'Descriptive aggregate of past user feedback. accepted/exposed uses logged candidate exposure rows; explicit worth_it is self-selected and has no exposure denominator. Neither is a causal conclusion — use them only as a weak prior; never override the current Goal or Task Context.',
    `rows: ${summary.rows}; suggestion groups: ${summary.suggestionGroups}`,
    `signals: accepted=${summary.bySignal.accepted}, dismissed=${summary.bySignal.dismissed}, worth_it=${summary.bySignal.worth_it}, not_worth_it=${summary.bySignal.not_worth_it}`,
    `explicit worth_it: ${summary.explicitWorthIt.worthIt}/${summary.explicitWorthIt.worthIt + summary.explicitWorthIt.notWorthIt}` + (summary.explicitWorthIt.rate === null ? '' : ` (${(summary.explicitWorthIt.rate * 100).toFixed(0)}%)`),
  ]
  const buckets = Object.entries(summary.explicitWorthByLeverageBucket)
    .filter(([, value]) => value.worthIt + value.notWorthIt > 0)
    .map(([bucket, value]) => `${bucket}: ${value.worthIt}/${value.worthIt + value.notWorthIt}`)
  if (buckets.length > 0) lines.push('explicit worth_it by leverage bucket: ' + buckets.join(', '))
  if (summary.dismissedGroups > 0) lines.push('dismissed suggestion groups: ' + summary.dismissedGroups)
  const acceptedBuckets = Object.entries(summary.acceptedByLeverageBucket).filter(([, count]) => count > 0)
  if (acceptedBuckets.length > 0) {
    lines.push('accepted candidate signals by leverage bucket: ' + acceptedBuckets.map(([bucket, count]) => bucket + ': ' + count).join(', '))
  }
  const acceptedRanks = Object.entries(summary.acceptedCandidateIndexes).filter(([, count]) => count > 0)
  if (acceptedRanks.length > 0) lines.push('accepted displayed candidate ranks (0=top): ' + acceptedRanks.map(([rank, count]) => rank + ': ' + count).join(', '))
  if (summary.exposure.exposed > 0) {
    const exposurePct = summary.exposure.acceptedRate === null ? '' : ' (' + (summary.exposure.acceptedRate * 100).toFixed(0) + '%)'
    lines.push('accepted/exposed: ' + summary.exposure.accepted + '/' + summary.exposure.exposed + exposurePct)
    const exposureBuckets = Object.entries(summary.exposure.byLeverageBucket)
      .filter(([, value]) => value.exposed > 0)
      .map(([bucket, value]) => bucket + ': ' + value.accepted + '/' + value.exposed)
    if (exposureBuckets.length > 0) lines.push('accepted/exposed by leverage bucket: ' + exposureBuckets.join(', '))
    const exposureCategories = Object.entries(summary.exposure.byCategory)
      .map(([category, value]) => category + ': ' + value.accepted + '/' + value.exposed)
    if (exposureCategories.length > 0) lines.push('accepted/exposed by category: ' + exposureCategories.join(', '))
  } else if (summary.rows > 0) {
    lines.push('accepted/exposed: unavailable (no exposure rows logged)')
  }
  if (summary.exposure.unbackedAccepted > 0) lines.push('accepted signals without exposure rows (legacy/unbacked): ' + summary.exposure.unbackedAccepted)
  return lines.join('\n')
}

/**
 * Build the same system/user prompt pair the host plugin sends, from a plain
 * work snapshot. The optional feedback block is appended after the transcript
 * and is clearly descriptive; it never invents exposure data.
 */
export function buildStandalonePrompt(snapshot: NextUpStandaloneSnapshot): NextUpStandalonePrompt {
  const transcript = validateTranscript(snapshot.transcript)
  const mode = validateMode(snapshot.mode)
  const explicitLanguage = validateLanguage(snapshot.language)
  const language = explicitLanguage ?? suggestionLanguage(transcript)
  const maxCandidates = validateMaxCandidates(snapshot.maxCandidates)
  const maxSuggestionChars = validateMaxChars(snapshot.maxSuggestionChars)
  const taskContext = normalizeNextUpTaskContext(snapshot.taskContext)
  const feedbackSummary = snapshot.feedback === undefined && snapshot.exposure === undefined
    ? undefined
    : summarizeNextUpFeedback(snapshot.feedback ?? [], snapshot.exposure ?? [])
  const progressLedger = validateProgressLedger(snapshot.progressLedger)
  const framed = frameTranscript(
    transcript,
    snapshot.toolActivity ?? [],
    mode !== 'followup',
    snapshot.context,
    taskContext,
  )
  const calibration = mode === 'mixed' && feedbackSummary !== undefined ? frameFeedbackCalibration(feedbackSummary) : undefined
  const progress = mode === 'mixed' ? frameProgressLedger(progressLedger) : undefined
  const contextBlocks = [calibration, progress].filter((block): block is string => block !== undefined)
  return {
    system: systemPrompt(maxSuggestionChars, language, maxCandidates, mode),
    user: contextBlocks.length === 0 ? framed : framed + '\n\n' + contextBlocks.join('\n\n'),
    language,
    mode,
    maxCandidates,
    maxSuggestionChars,
    taskContext,
    feedbackSummary,
    progressLedger,
  }
}

/** Parse one full model response with exactly the host plugin's candidate rules. */
export function parseStandaloneCandidates(
  raw: string,
  options: { readonly maxCandidates?: number; readonly maxSuggestionChars?: number; readonly mode?: NextUpMode } = {},
): ReturnType<typeof finalCandidates> {
  return finalCandidates(raw, validateMaxCandidates(options.maxCandidates), validateMaxChars(options.maxSuggestionChars), validateMode(options.mode))
}


/** Options for the DSH-free OpenAI-compatible suggestion call. */
export interface StandaloneModelOptions {
  readonly model: string
  /** OpenAI-compatible base URL, for example http://127.0.0.1:11434/v1. */
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly maxOutputTokens?: number
  readonly timeoutMs?: number
  /** Injection seam for tests; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch
}

/** Result of a standalone suggestion call. */
export interface StandaloneModelResult {
  readonly model: string
  readonly candidates: readonly NextUpCandidate[]
  readonly ranked: readonly NextUpCandidate[]
  readonly raw: string
  readonly usage: unknown
}

/**
 * Send the already-built prompt to an OpenAI-compatible /chat/completions
 * endpoint and parse the response with the common candidate parser. This is a
 * transport adapter only: it adds no prompt logic and needs no DSH runtime.
 */
export async function requestStandaloneCandidates(
  prompt: NextUpStandalonePrompt,
  options: StandaloneModelOptions,
): Promise<StandaloneModelResult> {
  if (typeof options.model !== 'string' || options.model.trim() === '') throw new Error('nextup: standalone model is required')
  const baseUrl = (options.baseUrl ?? 'http://127.0.0.1:11434/v1').replace(/\/+$/, '')
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : baseUrl + '/chat/completions'
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.apiKey !== undefined && options.apiKey !== '') headers.authorization = 'Bearer ' + options.apiKey
  const fetcher = options.fetchImpl ?? fetch
  const response = await fetcher(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: options.model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      temperature: 0,
      max_tokens: options.maxOutputTokens ?? 800,
      stream: false,
    }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 120000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error('nextup: LLM HTTP ' + response.status + ': ' + text.slice(0, 500))
  let data: unknown
  try { data = JSON.parse(text) } catch { throw new Error('nextup: LLM response was not JSON: ' + text.slice(0, 500)) }
  const record = data !== null && typeof data === 'object' ? data as { choices?: unknown; usage?: unknown } : {}
  const first = Array.isArray(record.choices) ? record.choices[0] as { message?: { content?: unknown } } | undefined : undefined
  const content = first?.message?.content
  if (typeof content !== 'string') throw new Error('nextup: LLM response did not contain choices[0].message.content')
  const candidates = parseStandaloneCandidates(content, {
    mode: prompt.mode, maxCandidates: prompt.maxCandidates, maxSuggestionChars: prompt.maxSuggestionChars,
  })
  return { model: options.model, candidates, ranked: rankCandidates(candidates), raw: content, usage: record.usage ?? null }
}

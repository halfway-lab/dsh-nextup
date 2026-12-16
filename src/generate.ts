/**
 * Bounded auxiliary suggestion generation: transcript framing, secret
 * redaction, route resolution, deadline-fused LLM dispatch, and output
 * sanitization. Generation is PURE with respect to durability: it returns the
 * suggestion payload and the caller persists it through the plugin's own
 * storage domain (see ./records.ts). Nothing is ever written to the session
 * log — that is what made sessions unreadable (issue #4).
 * @module dsh-nextup/generate
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  createUserMessage,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { FinishReason, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { deadline, MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { NextUpStorageRecord } from './domain.ts'
import type { NextUpPreviewCandidate, NextUpTaskContext, NextUpTranscriptState } from './types.ts'
import type { NextUpFeedbackSummary } from './feedback.ts'
import { frameProgressLedger, type NextUpProgressLedger } from './progress-ledger.ts'
import { frameFeedbackCalibration } from './standalone.ts'
import type { Config } from './index.ts'
import {
  buildTranscript, finalCandidates, frameTranscript, previewCandidates, suggestionLanguage, systemPrompt,
} from './prompt.ts'
export { MAX_PROMPT_TOOL_ENTRIES, buildTranscript, finalCandidates, previewCandidates, suggestionLanguage, systemPrompt } from './prompt.ts'
export type { Transcript, TranscriptPair } from './prompt.ts'

/** Capability-owned timeout reason code for auxiliary suggestion requests. */
export const NEXTUP_TIMEOUT_CODE = 'NEXTUP_TIMEOUT'

/**
 * Suggestion generation is an opportunistic, must-be-fast-and-cheap auxiliary
 * call: reasoning/thinking is disabled. `off` maps to `thinking: disabled` on
 * the DeepSeek adapter and to `reasoning_effort: off` on OpenAI-compatible
 * (pi-ai) routes, so the request never spends budget on a chain of thought.
 */
const NEXTUP_REASONING_EFFORT = ReasoningEffortId('off')

/**
 * Informational purpose tag for auxiliary suggestion calls. The published
 * `GenerateOptions['purpose']` union predates the nextup capability and
 * no provider tailors transport for it yet, so the literal widens through
 * `unknown` once; the runtime value stays `'nextup'` for providers that
 * learn it later.
 */
const NEXTUP_PURPOSE = 'nextup' as unknown as Exclude<GenerateOptions['purpose'], undefined>

/**
 * Output-budget multiplier for the one retry after a thinking model spends its
 * whole budget on reasoning. `reasoningEffort: 'off'` only disables thinking on
 * adapters that honor it (the pi-ai adapter omits the option instead), so the
 * fallback must not depend on any provider-specific flag.
 */
const THINKING_RETRY_MAX_TOKENS_MULTIPLIER = 4

/** Validated immutable suggestion policy. */
export interface ResolvedNextUpConfig extends Config {}

/** Complete configuration key set for direct construction validation. */
const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'maxInputBytes',
  'maxOutputTokens',
  'timeoutMs',
  'maxRecentTurns',
  'maxTranscriptChars',
  'maxSuggestionChars',
  'maxCandidates',
  'mode',
  'provider',
  'model',
  'acceptKey',
])

/** Hard upper bound on generated candidates per completed turn. */
export const MAX_CANDIDATES = 5

/** Default candidate count when the policy omits `maxCandidates`. */
export const DEFAULT_CANDIDATES = 3

/** Validate one positive integer limit. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`nextup: ${name} must be a positive integer`)
  }
}

/**
 * Read one configuration field as plain data.
 *
 * `dsh >= 0.2.0` settings expose a `volatile()`-marked field as a live
 * reference (`{ get(), set() }`) rather than the value itself, so the loader
 * hands this plugin reference objects for exactly the fields the settings form
 * may edit live. Everything downstream wants plain JSON, so unwrap here — at
 * the one boundary where untrusted config enters — rather than at each read.
 * A non-reference value passes through unchanged, which keeps the plugin usable
 * with a plain config object (tests, direct composition).
 * @param value - a config field, possibly a volatile reference.
 * @returns the plain value.
 */
function readConfigField(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): unknown }).get()
  }
  return value
}

/**
 * Unwrap every volatile reference in a config object, dropping `undefined`
 * fields so an absent optional stays absent rather than becoming an explicit
 * undefined key.
 * @param config - the raw plugin config.
 * @returns a plain object of resolved values.
 */
function unwrapVolatileFields(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(config)) {
    const value = readConfigField(raw)
    if (value !== undefined) out[key] = value
  }
  return out
}

/**
 * Validate and detach the required suggestion policy.
 * @param config - untrusted plugin configuration.
 * @returns immutable policy with optional route absence preserved.
 */
export function resolveNextUpConfig(config: Config): ResolvedNextUpConfig {
  const candidate: unknown = config
  if (candidate === null || typeof candidate !== 'object') {
    throw new Error('nextup: configuration is required')
  }
  const value = unwrapVolatileFields(candidate as Record<string, unknown>) as unknown as Config
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`nextup: unknown config key "${key}"`)
  }
  assertPositiveInteger('maxInputBytes', value.maxInputBytes)
  assertPositiveInteger('maxOutputTokens', value.maxOutputTokens)
  assertPositiveInteger('timeoutMs', value.timeoutMs)
  if (value.maxRecentTurns !== undefined) assertPositiveInteger('maxRecentTurns', value.maxRecentTurns)
  assertPositiveInteger('maxTranscriptChars', value.maxTranscriptChars)
  assertPositiveInteger('maxSuggestionChars', value.maxSuggestionChars)
  if (value.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`nextup: timeoutMs must not exceed ${MAX_TIMER_DELAY_MS}`)
  }
  // provider and model are independent per-field overrides of the session route:
  // either may be set alone and the missing member falls back to the session's
  // latest logged route (see routeOf). Only a present override is validated.
  if (value.provider !== undefined
    && (typeof value.provider !== 'string' || value.provider.length === 0)) {
    throw new Error('nextup: provider override must be a non-empty string')
  }
  if (value.model !== undefined
    && (typeof value.model !== 'string' || value.model.length === 0)) {
    throw new Error('nextup: model override must be a non-empty string')
  }
  if (value.acceptKey !== undefined
    && (typeof value.acceptKey !== 'string' || value.acceptKey.trim().length === 0)) {
    throw new Error('nextup: acceptKey must be a non-empty shortcut string')
  }
  const maxCandidates = value.maxCandidates ?? DEFAULT_CANDIDATES
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > MAX_CANDIDATES) {
    throw new Error(`nextup: maxCandidates must be an integer between 1 and ${MAX_CANDIDATES}`)
  }
  const mode = value.mode ?? 'mixed'
  if (mode !== 'followup' && mode !== 'mixed') {
    throw new Error('nextup: mode must be "followup" or "mixed"')
  }
  return deepFreeze(Object.assign({}, value, { maxCandidates, mode }))
}

/**
 * Resolve the effective route: an explicit override wins for a member, and a
 * missing member falls back to the session's latest logged request route.
 * An override whose provider has no registered adapter is stale (a harness
 * upgrade can retire a provider name while the settings card keeps it), so the
 * whole override is dropped in favour of the session route.
 * @param ctx - context exposing the LLM adapter registry.
 * @param session - session whose logged request header supplies the fallback.
 * @param config - validated suggestion policy.
 * @returns the complete route, or throws when neither a configured pair nor a
 * logged session route supplies every member.
 */
function routeOf(
  ctx: Context,
  session: Session,
  config: ResolvedNextUpConfig,
): { readonly provider: string; readonly model: string } {
  const registered = new Set(ctx.llm.listProviders().map(info => info.id))
  const staleProvider = config.provider !== undefined && !registered.has(config.provider)
  const route = session.requestHeader()?.config
  const provider = staleProvider ? route?.provider : config.provider ?? route?.provider
  const model = staleProvider ? route?.model : config.model ?? route?.model
  if (provider !== undefined && model !== undefined && provider.length > 0 && model.length > 0) {
    return { provider, model }
  }
  throw new Error('nextup: no complete route is available; configure provider and model, or run a turn that logs a session route')
}

/** Translate terminal finish reasons into an auxiliary-call failure. */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'stop':
      return undefined
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message) as Error & { code?: string }
      error.code = finish.failure.code
      return error
    }
    case 'max-tokens':
      return new Error('nextup: suggestion output reached maxOutputTokens')
    case 'tool-calls':
      return new Error('nextup: suggestion model unexpectedly requested a tool')
    /* v8 ignore next 2 -- FinishReason is a closed five-member union; this default cannot be reached */
    default:
      return new Error(`nextup: unsupported finish reason "${String((finish as { kind?: unknown }).kind)}"`)
  }
}

/** One drained auxiliary call: its content blocks and terminal finish reason. */
interface DrainResult {
  readonly blocks: ReturnType<BlockAssembler['blocks']>
  readonly finish: FinishReason
}

/**
 * Whether a reply spent its output budget on reasoning and emitted no text.
 *
 * A genuine "stay silent" reply is a `stop` with an empty text block and no
 * reasoning; that stays a silent no-suggestion. Terminal errors and tool calls
 * are never masks for this miss — they remain failures.
 * @param result - one drained auxiliary call.
 * @returns true when a larger output budget is worth one retry.
 */
function isThinkingOnlyMiss(result: DrainResult): boolean {
  if (result.finish.kind !== 'stop' && result.finish.kind !== 'max-tokens') return false
  const hasText = result.blocks.some(block => block.type === 'text' && block.text.trim().length > 0)
  if (hasText) return false
  return result.blocks.some(block => block.type === 'reasoning') || result.finish.kind === 'max-tokens'
}

/** In-flight preview update delivered while candidate text streams in. */
export interface NextUpPreviewDraft {
  /** Seq of the last model-visible message the transcript was built from. */
  readonly baseSeq: number
  /** Candidate lines parsed from the partial stream so far. */
  readonly suggestions: readonly NextUpPreviewCandidate[]
  /** Exact auxiliary LLM route. */
  readonly route: { readonly provider: string; readonly model: string }
}

/**
 * Generate candidates for a completed turn through the shared auxiliary LLM
 * call. The call streams; `onPreview` receives parsed candidate lines as they
 * arrive so the composer can show them before the final record is persisted.
 * @param ctx - context exposing the registered LLM service.
 * @param config - validated suggestion policy.
 * @param session - owning session log.
 * @param turn - completed turn whose completion this suggestion answers.
 * @param transcriptState - retained transcript fold state.
 * @param signal - cancellation forwarded to the auxiliary call.
 * @param onPreview - optional progressive preview callback (one per parsed change).
 * @param taskContext - optional normalized task context from the next-step board.
 * @param feedbackSummary - optional descriptive aggregate of real feedback (mixed mode only).
 * @param progressLedger - optional durable board-progress ledger; its newest delta is shown in mixed mode.
 * @returns the generated suggestion record, or `undefined` when the model
 * produced no usable suggestion (an empty or semantically rejectable reply —
 * the system prompt tells it to reply with nothing when the next step is not
 * obvious). Genuine failures throw. Persisting the result is the caller's job.
 */
export async function generateSuggestion(
  ctx: Context,
  config: ResolvedNextUpConfig,
  session: Session,
  turn: number,
  transcriptState: NextUpTranscriptState,
  signal: AbortSignal,
  onPreview?: (preview: NextUpPreviewDraft) => void,
  taskContext?: NextUpTaskContext,
  feedbackSummary?: NextUpFeedbackSummary,
  progressLedger?: NextUpProgressLedger,
): Promise<NextUpStorageRecord | undefined> {
  signal.throwIfAborted()
  const transcript = buildTranscript(transcriptState, config.maxRecentTurns ?? 1, config.maxTranscriptChars)
  if (transcript === undefined) {
    throw new Error('nextup: session has no model-visible transcript to suggest from')
  }
  const route = routeOf(ctx, session, config)
  const maxCandidates = config.maxCandidates ?? DEFAULT_CANDIDATES
  const mode = config.mode ?? 'mixed'
  // transcript.pairs is a suffix of the retained entries. Pass only its older
  // prefix as history: counting the same recent user row twice would distort
  // the four-user-message language window.
  const olderEntryCount = Math.max(0, transcriptState.entries.length - transcript.pairs.length)
  const language = suggestionLanguage(
    transcript.pairs,
    transcriptState.entries.slice(0, olderEntryCount).map(entry => ({ role: entry.role, text: entry.text })),
  )
  const system = systemPrompt(config.maxSuggestionChars, language, maxCandidates, mode)
  const framed = frameTranscript(
    transcript.pairs,
    transcript.toolActivity,
    mode !== 'followup',
    mode !== 'followup' ? transcript.context : undefined,
    mode !== 'followup' ? taskContext : undefined,
  )
  const calibration = mode === 'mixed' && feedbackSummary !== undefined
    ? frameFeedbackCalibration(feedbackSummary)
    : undefined
  const progress = mode === 'mixed' ? frameProgressLedger(progressLedger) : undefined
  const contextBlocks = [calibration, progress].filter((block): block is string => block !== undefined)
  const promptText = contextBlocks.length === 0 ? framed : framed + '\n\n' + contextBlocks.join('\n\n')
  const inputBytes = Buffer.byteLength(promptText, 'utf8')
  if (inputBytes > config.maxInputBytes) {
    throw new Error(`nextup: input is ${inputBytes} bytes, exceeding maxInputBytes ${config.maxInputBytes}`)
  }
  const messages: Message[] = [createUserMessage({
    content: [{ type: 'text', text: promptText }],
    source: { kind: 'nextup', plugin: 'dsh-nextup', form: 'transcript' },
  })]
  using callDeadline = deadline(signal, config.timeoutMs, NEXTUP_TIMEOUT_CODE)
  const requestOptions = (reasoningOff: boolean, maxTokens: number): GenerateOptions => deepFreeze({
    provider: route.provider,
    model: route.model,
    messages,
    system,
    maxTokens,
    sessionId: session.id,
    purpose: NEXTUP_PURPOSE,
    ...(reasoningOff ? { reasoningEffort: NEXTUP_REASONING_EFFORT } : {}),
    signal: callDeadline.signal,
  })
  // The request is tried reasoning-off first (fast and cheap); a model whose
  // adapter rejects `off` (UNSUPPORTED_REASONING_EFFORT) retries without the
  // override so a suggestion still generates. The only durable trace of the
  // exchange is the suggestion record; the thinking-model fallback below is
  // the one case that reports a warning.
  callDeadline.signal.throwIfAborted()
  let streamedText = ''
  let lastPreviewKey = ''
  const emitPreview = (raw: string): void => {
    if (onPreview === undefined) return
    const suggestions = previewCandidates(raw, maxCandidates, config.maxSuggestionChars, mode)
    if (suggestions.length === 0) return
    const key = suggestions.join('\n')
    if (key === lastPreviewKey) return
    lastPreviewKey = key
    onPreview({ baseSeq: transcript.baseSeq, suggestions, route })
  }
  const drain = async (options: GenerateOptions): Promise<DrainResult> => {
    const assembler = new BlockAssembler()
    streamedText = ''
    for await (const chunk of ctx.llm.stream(options)) {
      callDeadline.signal.throwIfAborted()
      assembler.push(chunk)
      if (chunk.type === 'text-delta') {
        streamedText += chunk.text
        emitPreview(streamedText)
      }
    }
    callDeadline.signal.throwIfAborted()
    const result: DrainResult = { blocks: assembler.blocks(), finish: assembler.finish }
    const terminalError = finishError(result.finish)
    // A reasoning-only miss is handled by the retry below instead of failing
    // here, so the caller can inspect the blocks that explain the miss.
    if (terminalError !== undefined && !isThinkingOnlyMiss(result)) throw terminalError
    return result
  }
  let reasoningOff = true
  let result: DrainResult
  try {
    result = await drain(requestOptions(true, config.maxOutputTokens))
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code !== 'UNSUPPORTED_REASONING_EFFORT') throw error
    reasoningOff = false
    result = await drain(requestOptions(false, config.maxOutputTokens))
  }
  // A thinking model can consume the entire output budget on reasoning and
  // return no text. `off` cannot prevent that on every adapter, so retry once
  // with a larger budget — provider-agnostic, and visible instead of silent.
  if (isThinkingOnlyMiss(result)) {
    ctx.logger.warn('nextup: suggestion model returned reasoning-only output; retrying with a larger output budget')
    result = await drain(requestOptions(reasoningOff, config.maxOutputTokens * THINKING_RETRY_MAX_TOKENS_MULTIPLIER))
    if (isThinkingOnlyMiss(result)) {
      throw new Error('nextup: suggestion model returned reasoning-only output even with a larger output budget')
    }
  }
  const blocks = result.blocks
  if (blocks.some(block => block.type === 'tool-call')) {
    throw new Error('nextup: suggestion output must contain text only')
  }
  const assembledText = blocks
    .filter((block): block is Extract<(typeof blocks)[number], { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join(' ')
  // Prefer the raw streamed text for line splitting (block assembly joins
  // multiple text blocks with a space); fall back to the assembled blocks if a
  // provider emitted no text deltas.
  const rawText = streamedText.trim().length > 0 ? streamedText : assembledText
  const suggestions = finalCandidates(rawText, maxCandidates, config.maxSuggestionChars, mode)
  if (suggestions.length === 0) {
    // An empty or semantically rejectable reply is a normal "no suggestion"
    // (the prompt tells the model to stay silent when the next step is not
    // obvious), not a failure. Nothing reaches the log.
    return undefined
  }
  return {
    version: 2,
    turn,
    baseSeq: transcript.baseSeq,
    suggestions,
    route,
    acceptKey: config.acceptKey ?? 'Tab',
  }
}

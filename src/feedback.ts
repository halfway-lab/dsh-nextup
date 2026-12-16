/**
 * Request validation and record construction for real-user feedback.
 *
 * The browser only names a displayed candidate (index in leverage order) and
 * a signal; the host reconstructs the candidate text, kind, category and
 * leverage from its own stored suggestion instead of trusting client text.
 * @module dsh-nextup/feedback
 */

import type { NextUpCandidate } from './types.ts'
import type { NextUpExposureRecord, NextUpFeedbackRecord } from './domain.ts'
import {
  NEXTUP_FEEDBACK_SIGNALS,
  type NextUpFeedbackPayload,
  type NextUpFeedbackSignal,
} from './rpc-contract.ts'
import { isDirectionFallbackNote, rankCandidates } from './browser/candidate-ranking.ts'

const COPY_CATEGORIES = new Set([
  'correctness', 'tests', 'performance', 'security', 'stability',
  'content', 'ux', 'maintainability', 'general',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && value.trim() === value && !/[\u0000-\u001f]/u.test(value)
}

function isSignal(value: unknown): value is NextUpFeedbackSignal {
  return typeof value === 'string' && (NEXTUP_FEEDBACK_SIGNALS as readonly string[]).includes(value)
}

function isCandidateIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Validate one untrusted browser feedback payload.
 * accepted/worth_it/not_worth_it need a non-negative candidate index;
 * dismissed refers to the whole displayed suggestion, so its index is null.
 * @param value - decoded request JSON.
 * @returns the normalized payload, or undefined when malformed.
 */
export function parseNextUpFeedbackPayload(value: unknown): NextUpFeedbackPayload | undefined {
  if (!isRecord(value)) return undefined
  const { sessionId, turn, baseSeq, candidateIndex, signal } = value
  if (!isSessionId(sessionId) || !isSignal(signal)) return undefined
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1) return undefined
  if (typeof baseSeq !== 'number' || !Number.isSafeInteger(baseSeq) || baseSeq < 0) return undefined
  if (signal === 'dismissed') {
    if (candidateIndex !== null) return undefined
  } else if (!isCandidateIndex(candidateIndex)) {
    return undefined
  }
  return { sessionId, turn, baseSeq, candidateIndex: candidateIndex as number | null, signal }
}

/**
 * Resolve a candidate by its displayed index: leverage-ranked, fallback notes
 * excluded exactly as the browser candidate list does.
 * @param candidates - stored candidate list in model order.
 * @param index - 0-based index in the displayed order, or null for dismissal.
 * @returns the candidate, or undefined for an out-of-range index.
 */
export function displayedFeedbackCandidate(
  candidates: readonly NextUpCandidate[],
  index: number | null,
): NextUpCandidate | undefined {
  if (index === null) return undefined
  return rankCandidates(candidates)
    .filter(candidate => !isDirectionFallbackNote(candidate))
    .at(index)
}

/**
 * Build the durable feedback row from a validated payload and the authoritative
 * stored candidate. Candidate metadata is never accepted from the browser.
 * @param payload - validated feedback payload.
 * @param candidate - displayed candidate resolved from the stored suggestion.
 * @param now - injection seam for tests; epoch milliseconds.
 * @returns the feedback record to persist.
 */
export function buildNextUpFeedbackRecord(
  payload: NextUpFeedbackPayload,
  candidate: NextUpCandidate | undefined,
  now: number = Date.now(),
): NextUpFeedbackRecord | undefined {
  if (payload.candidateIndex !== null && candidate === undefined) return undefined
  if (candidate !== undefined && candidate.category !== undefined && !COPY_CATEGORIES.has(candidate.category)) {
    return undefined
  }
  return {
    version: 1,
    sessionId: payload.sessionId,
    turn: payload.turn,
    baseSeq: payload.baseSeq,
    signal: payload.signal,
    candidateIndex: payload.candidateIndex,
    candidateText: candidate?.text ?? null,
    kind: candidate?.kind ?? null,
    category: candidate?.category ?? null,
    leverage: candidate?.leverage ?? null,
    createdAt: now,
  }
}

/** Coarse leverage buckets used for feedback roll-ups. */
export type NextUpFeedbackLeverageBucket = 'unscored' | '0-39' | '40-69' | '70-89' | '90-100'

/** Accepted/exposed counts and their rate over a set of generated candidate exposures. */
export interface NextUpExposureRateSummary {
  readonly exposed: number
  readonly accepted: number
  readonly acceptedRate: number | null
}

/** Exposure-denominator view: accepted feedback matched to every generated candidate. */
export interface NextUpFeedbackExposureSummary extends NextUpExposureRateSummary {
  readonly exposedSuggestionGroups: number
  readonly byLeverageBucket: Record<NextUpFeedbackLeverageBucket, NextUpExposureRateSummary>
  readonly byCategory: Record<string, NextUpExposureRateSummary>
}

/** Aggregate counters over feedback rows; rates are null when their denominator is zero. */
export interface NextUpFeedbackSummary {
  readonly rows: number
  readonly suggestionGroups: number
  readonly bySignal: Record<NextUpFeedbackSignal, number>
  readonly explicitWorthIt: { readonly worthIt: number; readonly notWorthIt: number; readonly rate: number | null }
  readonly dismissedGroups: number
  readonly acceptedCandidateIndexes: Record<string, number>
  readonly acceptedByLeverageBucket: Record<string, number>
  readonly explicitWorthByLeverageBucket: Record<NextUpFeedbackLeverageBucket, {
    readonly worthIt: number
    readonly notWorthIt: number
    readonly rate: number | null
  }>
  /** Acceptance rate over the exposure denominator, not just feedback rows. */
  readonly exposure: NextUpFeedbackExposureSummary
}

function leverageBucket(leverage: number | null): NextUpFeedbackLeverageBucket {
  if (leverage === null) return 'unscored'
  if (leverage >= 90) return '90-100'
  if (leverage >= 70) return '70-89'
  if (leverage >= 40) return '40-69'
  return '0-39'
}

const FEEDBACK_BUCKETS: NextUpFeedbackLeverageBucket[] = ['unscored', '0-39', '40-69', '70-89', '90-100']

function exposureJoinKey(sessionId: string, turn: number, baseSeq: number, rank: number): string {
  return JSON.stringify([sessionId, turn, baseSeq, rank])
}

/**
 * Roll up feedback rows and exposure rows. Without exposure rows the
 * accepted/exposed view has a zero denominator and a null rate: accepted
 * feedback counts are never turned into a rate without logged candidates.
 * @param records - durable feedback rows, in any order.
 * @param exposureRecords - per-candidate exposure rows written by the prompt path.
 * @returns deterministic summary ready for a CLI/JSON report.
 */
export function summarizeNextUpFeedback(
  records: readonly NextUpFeedbackRecord[],
  exposureRecords: readonly NextUpExposureRecord[] = [],
): NextUpFeedbackSummary {
  const bySignal: Record<NextUpFeedbackSignal, number> = { accepted: 0, dismissed: 0, worth_it: 0, not_worth_it: 0 }
  const groups = new Set<string>()
  const dismissedGroups = new Set<string>()
  const acceptedCandidateIndexes: Record<string, number> = {}
  const acceptedByLeverageBucket: Record<string, number> = {}
  const explicitWorthByLeverageBucket = Object.fromEntries(FEEDBACK_BUCKETS.map(bucket => [bucket, { worthIt: 0, notWorthIt: 0, rate: null as number | null }])) as unknown as NextUpFeedbackSummary['explicitWorthByLeverageBucket']
  const bump = (target: Record<string, number>, key: string): void => { target[key] = (target[key] ?? 0) + 1 }
  for (const record of records) {
    bySignal[record.signal] += 1
    const group = record.sessionId + '\u0000' + String(record.turn) + '\u0000' + String(record.baseSeq)
    groups.add(group)
    if (record.signal === 'dismissed') dismissedGroups.add(group)
    const bucket = leverageBucket(record.leverage)
    if (record.signal === 'accepted') {
      bump(acceptedCandidateIndexes, String(record.candidateIndex ?? 'null'))
      bump(acceptedByLeverageBucket, bucket)
    }
    if (record.signal === 'worth_it' || record.signal === 'not_worth_it') {
      const entry = explicitWorthByLeverageBucket[bucket]
      const next = entry as { worthIt: number; notWorthIt: number; rate: number | null }
      if (record.signal === 'worth_it') next.worthIt += 1
      else next.notWorthIt += 1
    }
  }
  const rateOf = (worthIt: number, notWorthIt: number): number | null => worthIt + notWorthIt > 0 ? worthIt / (worthIt + notWorthIt) : null
  for (const bucket of FEEDBACK_BUCKETS) {
    const entry = explicitWorthByLeverageBucket[bucket] as { worthIt: number; notWorthIt: number; rate: number | null }
    entry.rate = rateOf(entry.worthIt, entry.notWorthIt)
  }
  const acceptedExposureKeys = new Set<string>()
  for (const record of records) {
    if (record.signal === 'accepted' && record.candidateIndex !== null) {
      acceptedExposureKeys.add(exposureJoinKey(record.sessionId, record.turn, record.baseSeq, record.candidateIndex))
    }
  }
  const exposureByLeverage = Object.fromEntries(FEEDBACK_BUCKETS.map(bucket => [bucket, {
    exposed: 0, accepted: 0, acceptedRate: null as number | null,
  }])) as unknown as Record<NextUpFeedbackLeverageBucket, { exposed: number; accepted: number; acceptedRate: number | null }>
  const exposureByCategory: Record<string, { exposed: number; accepted: number; acceptedRate: number | null }> = {}
  const seenExposures = new Set<string>()
  const exposedGroups = new Set<string>()
  let exposed = 0
  let acceptedExposures = 0
  for (const exposure of exposureRecords) {
    if (!exposure.selectable) continue
    const key = exposureJoinKey(exposure.sessionId, exposure.turn, exposure.baseSeq, exposure.candidateIndex)
    if (seenExposures.has(key)) continue
    seenExposures.add(key)
    exposed += 1
    exposedGroups.add(exposure.sessionId + '\u0000' + String(exposure.turn) + '\u0000' + String(exposure.baseSeq))
    const matched = acceptedExposureKeys.has(key)
    if (matched) acceptedExposures += 1
    const bucket = leverageBucket(exposure.leverage)
    const bucketEntry = exposureByLeverage[bucket]
    bucketEntry.exposed += 1
    if (matched) bucketEntry.accepted += 1
    const category = exposure.category ?? 'followup'
    exposureByCategory[category] ??= { exposed: 0, accepted: 0, acceptedRate: null }
    exposureByCategory[category].exposed += 1
    if (matched) exposureByCategory[category].accepted += 1
  }
  for (const bucket of FEEDBACK_BUCKETS) {
    const entry = exposureByLeverage[bucket]
    entry.acceptedRate = entry.exposed > 0 ? entry.accepted / entry.exposed : null
  }
  for (const entry of Object.values(exposureByCategory)) {
    entry.acceptedRate = entry.exposed > 0 ? entry.accepted / entry.exposed : null
  }
  const exposure: NextUpFeedbackExposureSummary = {
    exposed,
    accepted: acceptedExposures,
    acceptedRate: exposed > 0 ? acceptedExposures / exposed : null,
    exposedSuggestionGroups: exposedGroups.size,
    byLeverageBucket: exposureByLeverage,
    byCategory: Object.fromEntries(Object.entries(exposureByCategory).sort(([left], [right]) => left.localeCompare(right))),
  }
  return {
    rows: records.length,
    suggestionGroups: groups.size,
    bySignal,
    explicitWorthIt: { worthIt: bySignal.worth_it, notWorthIt: bySignal.not_worth_it, rate: rateOf(bySignal.worth_it, bySignal.not_worth_it) },
    dismissedGroups: dismissedGroups.size,
    acceptedCandidateIndexes,
    acceptedByLeverageBucket,
    explicitWorthByLeverageBucket,
    exposure,
  }
}

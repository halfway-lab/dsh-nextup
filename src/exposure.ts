/**
 * Per-candidate exposure denominator helpers.
 *
 * Every generated candidate is written to the exposure table in display-rank
 * order. Feedback candidateIndex values refer to the filterable portion of
 * that order (the direction fallback note is not selectable), so the row also
 * carries selectable so calibration can exclude non-contestable entries.
 * @module dsh-nextup/exposure
 */

import { createHash } from 'node:crypto'
import type { NextUpExposureRecord, NextUpFeedbackRecord, NextUpStorageRecord } from './domain.ts'
import { isDirectionFallbackNote, rankCandidates } from './browser/candidate-ranking.ts'

/**
 * Deterministic per-record key for one exposed candidate.
 * The key is independent of text so re-generation of the same displayed slot
 * overwrites rather than double-counts the denominator.
 */
export function exposureStorageKey(record: Pick<NextUpExposureRecord,
  'sessionId' | 'turn' | 'baseSeq' | 'rank'>): string {
  return 'ex-' + createHash('sha256')
    .update(JSON.stringify([record.sessionId, record.turn, record.baseSeq, record.rank]))
    .digest('hex').slice(0, 32)
}

/**
 * Expand one stored suggestion into one exposure row per generated candidate.
 * Rows follow rankCandidates display order (leverage descending); each carries
 * rank/category/leverage even without feedback. The fallback note stays in the
 * rows (selectable=false) so the denominator can explicitly exclude it.
 * @param sessionId - owning session.
 * @param record - stored generated suggestion record.
 * @param now - epoch milliseconds (injected for deterministic tests).
 */
export function buildExposureRecords(
  sessionId: string,
  record: NextUpStorageRecord,
  now: number = Date.now(),
): NextUpExposureRecord[] {
  return rankCandidates(record.suggestions).map((candidate, rank) => ({
    version: 1,
    sessionId,
    turn: record.turn,
    baseSeq: record.baseSeq,
    rank,
    candidateIndex: rank,
    candidateText: candidate.text,
    kind: candidate.kind ?? 'followup',
    category: candidate.category ?? null,
    leverage: candidate.leverage ?? null,
    selectable: !isDirectionFallbackNote(candidate),
    createdAt: now,
  }))
}

/** Why an accepted feedback row has no matching exposure and whether it is recoverable. */
export type NextUpUnbackedAcceptedCause =
  | 'recoverable'
  | 'overwritten'
  | 'missing-suggestion-record'
  | 'candidate-not-found'
  | 'other'

/** One unbacked accepted feedback row with its diagnosis. */
export interface NextUpUnbackedAcceptedEntry {
  readonly sessionId: string
  readonly turn: number
  readonly baseSeq: number
  readonly candidateIndex: number | null
  readonly cause: NextUpUnbackedAcceptedCause
}

/** Recovery-oriented diagnosis of accepted feedback not represented in the exposure denominator. */
export interface NextUpUnbackedAcceptedDiagnosis {
  readonly acceptedSignals: number
  readonly matchedAccepted: number
  readonly unbackedAccepted: number
  readonly recoverable: number
  readonly unrecoverable: number
  readonly byCause: Record<NextUpUnbackedAcceptedCause, number>
  readonly entries: readonly NextUpUnbackedAcceptedEntry[]
}

function acceptedDiagnosisKey(sessionId: string, turn: number, baseSeq: number, candidateIndex: number): string {
  return JSON.stringify([sessionId, turn, baseSeq, candidateIndex])
}

/**
 * Distinguish unbacked accepted feedback that the backfill can still recover
 * from the newest stored suggestion, from rows whose suggestion record was
 * overwritten, missing on disk, or lacks the accepted candidate. Only a genuine
 * candidate list from a stored record counts as recoverable.
 * @param feedbackRecords - all feedback rows.
 * @param exposureRecords - already recorded exposure rows (before or after a backfill).
 * @param storedSuggestions - the one retained suggestion record per session.
 */
export function diagnoseUnbackedAccepted(
  feedbackRecords: readonly NextUpFeedbackRecord[],
  exposureRecords: readonly NextUpExposureRecord[],
  storedSuggestions: ReadonlyMap<string, NextUpStorageRecord>,
): NextUpUnbackedAcceptedDiagnosis {
  const exposedKeys = new Set<string>()
  for (const exposure of exposureRecords) {
    if (exposure.selectable) exposedKeys.add(acceptedDiagnosisKey(exposure.sessionId, exposure.turn, exposure.baseSeq, exposure.candidateIndex))
  }
  const byCause: Record<NextUpUnbackedAcceptedCause, number> = {
    recoverable: 0,
    overwritten: 0,
    'missing-suggestion-record': 0,
    'candidate-not-found': 0,
    other: 0,
  }
  const entries: NextUpUnbackedAcceptedEntry[] = []
  let acceptedSignals = 0
  let matchedAccepted = 0
  for (const feedback of feedbackRecords) {
    if (feedback.signal !== 'accepted') continue
    acceptedSignals += 1
    if (feedback.candidateIndex !== null
      && exposedKeys.has(acceptedDiagnosisKey(feedback.sessionId, feedback.turn, feedback.baseSeq, feedback.candidateIndex))) {
      matchedAccepted += 1
      continue
    }
    let cause: NextUpUnbackedAcceptedCause
    const stored = storedSuggestions.get(feedback.sessionId)
    if (stored === undefined) cause = 'missing-suggestion-record'
    else if (stored.turn === feedback.turn && stored.baseSeq === feedback.baseSeq) {
      const candidate = feedback.candidateIndex === null
        ? undefined
        : buildExposureRecords(feedback.sessionId, stored).find(row => row.candidateIndex === feedback.candidateIndex && row.selectable)
      cause = candidate === undefined ? 'candidate-not-found' : 'recoverable'
    } else if (stored.turn > feedback.turn || (stored.turn === feedback.turn && stored.baseSeq > feedback.baseSeq)) {
      cause = 'overwritten'
    } else cause = 'other'
    byCause[cause] += 1
    entries.push({
      sessionId: feedback.sessionId, turn: feedback.turn, baseSeq: feedback.baseSeq,
      candidateIndex: feedback.candidateIndex, cause,
    })
  }
  const recoverable = byCause.recoverable
  return {
    acceptedSignals,
    matchedAccepted,
    unbackedAccepted: entries.length,
    recoverable,
    unrecoverable: entries.length - recoverable,
    byCause,
    entries,
  }
}

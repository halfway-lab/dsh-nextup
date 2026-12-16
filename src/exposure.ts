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
import type { NextUpExposureRecord, NextUpStorageRecord } from './domain.ts'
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

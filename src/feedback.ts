/**
 * Request validation and record construction for real-user feedback.
 *
 * The browser only names a displayed candidate (index in leverage order) and
 * a signal; the host reconstructs the candidate text, kind, category and
 * leverage from its own stored suggestion instead of trusting client text.
 * @module dsh-nextup/feedback
 */

import type { NextUpCandidate } from './types.ts'
import type { NextUpFeedbackRecord } from './domain.ts'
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


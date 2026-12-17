/**
 * Host-side vocabulary of the nextup domain: the durable storage record and
 * the session message-source merge. Kept separate from ./types.ts (the pure
 * client-safe outlet) because these declarations pull dsh-llm into the program.
 *
 * The suggestion is persisted in this plugin's own storage domain — NOT as a
 * session-log write of any kind. A suggestion is plugin-owned derived state.
 * @module dsh-nextup/domain
 */

import type { NextUpCandidate } from './types.ts'
import type { NextUpFeedbackSignal } from './rpc-contract.ts'

/**
 * Whole-value durable record of the latest suggestion for one session:
 * version 2 stores the ordered multi-candidate list.
 */
export interface NextUpStorageRecord {
  /** Format version of the stored record. */
  readonly version: 2
  /** Completed turn whose completion this suggestion answers. */
  readonly turn: number
  /** Seq of the last model-visible message the transcript was built from. */
  readonly baseSeq: number
  /** Ordered next-step candidates. */
  readonly suggestions: readonly NextUpCandidate[]
  /** Exact auxiliary LLM route. */
  readonly route?: { readonly provider: string; readonly model: string }
  /** Composer shortcut that accepts the selected candidate into the draft. */
  readonly acceptKey: string
}

/**
 * One durable real-user feedback event. It references a displayed
 * suggestion by session, turn, transcript base sequence and candidate index
 * (0-based in the leverage-ranked display order). Candidate text is included
 * for later aggregate review and stays only in the plugin's own storage
 * domain, never in the session log.
 */
export interface NextUpFeedbackRecord {
  readonly version: 1
  readonly sessionId: string
  readonly turn: number
  readonly baseSeq: number
  readonly signal: NextUpFeedbackSignal
  readonly candidateIndex: number | null
  readonly candidateText: string | null
  readonly kind: 'followup' | 'proactive' | null
  readonly category: NextUpCandidate['category'] | null
  readonly leverage: number | null
  readonly createdAt: number
}

/**
 * One generated candidate exposed to the user. The exposure table is the
 * denominator for calibration: every candidate in a generated suggestion is
 * written once per display rank, not only candidates that got feedback.
 * `candidateIndex` is the same 0-based displayed index used by feedback
 * payloads (fallback notes are logged with selectable=false and must not be
 * counted in the denominator).
 */
export interface NextUpExposureRecord {
  readonly version: 1
  readonly sessionId: string
  readonly turn: number
  readonly baseSeq: number
  /** 0-based displayed rank (rankCandidates order). */
  readonly rank: number
  /** Alias of rank for joining with NextUpFeedbackRecord.candidateIndex. */
  readonly candidateIndex: number
  readonly candidateText: string
  readonly kind: 'followup' | 'proactive'
  readonly category: NextUpCandidate['category'] | null
  readonly leverage: number | null
  /** False for the unscored no-high-value fallback note (not a feedback target). */
  readonly selectable: boolean
  readonly createdAt: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Programmatic input from this capability's own bounded auxiliary call.
     * `dsh >= 0.2.0` removed the shared catch-all `plugin` source kind: each
     * producer declares its own kind, so this plugin names itself.
     */
    'nextup': {
      readonly kind: 'nextup'
      /** Plugin package that produced the message. */
      readonly plugin: string
      /** Which part of the auxiliary exchange this message carries. */
      readonly form: 'transcript'
    }
  }
}

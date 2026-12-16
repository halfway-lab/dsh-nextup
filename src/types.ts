/**
 * Pure types of the nextup domain: the shared suggestion payloads and the
 * host-only transcript fold state, free of this package's host-side imports
 * (cordis events, dsh-llm, the plugin).
 *
 * The suggestion payload is stored in this plugin's own storage domain and
 * served over the plugin's own fetch route; nothing is written to the session
 * log (a plugin-private event type made sessions unreadable on cold read in
 * DSH 0.2.x, so delivery never touches the log).
 *
 * @module dsh-nextup/types
 */

/** One next-step candidate: sanitized single-line text plus its truncation flag. */
export type NextUpMode = 'followup' | 'mixed'

/** What a candidate is for: the user's probable next prompt, or a proactive step. */
export type NextUpCandidateKind = 'followup' | 'proactive'

/** Review dimension of a proactive advisory candidate. */
export type NextUpAdvisoryCategory =
  | 'correctness'
  | 'tests'
  | 'performance'
  | 'security'
  | 'stability'
  | 'content'
  | 'ux'
  | 'maintainability'
  | 'general'

export interface NextUpCandidate {
  /** Sanitized, single-line candidate text (accepted into the composer). */
  readonly text: string
  /** Whether the candidate was truncated to `maxSuggestionChars`. */
  readonly truncated: boolean
  /**
   * Candidate kind. Optional so v0.1 records without it remain readable; an
   * absent kind is treated as `followup`.
   */
  readonly kind?: NextUpCandidateKind
  /** Advisory category for `proactive` candidates; absent for follow-ups. */
  readonly category?: NextUpAdvisoryCategory
  /** Optional model-declared leverage score (0-100), highest first. */
  readonly leverage?: number
}

/** One candidate line parsed from the streaming preview (kind always present). */
export interface NextUpPreviewCandidate {
  /** Sanitized candidate text. */
  readonly text: string
  /** Candidate kind parsed from the model's line prefix. */
  readonly kind: NextUpCandidateKind
  /** Advisory category parsed from the line prefix when present. */
  readonly category?: NextUpAdvisoryCategory
  /** Optional model-declared leverage score (0-100), highest first. */
  readonly leverage?: number
}

/**
 * The final suggestion generated after one completed turn, whole-value per
 * record. Candidates are ordered by likelihood; the client lets the user cycle
 * before accepting one into the editable draft.
 */
export interface NextUpSuggestion {
  /** Completed turn whose completion this suggestion answers. */
  readonly turn: number
  /** Seq of the last model-visible message the transcript was built from. */
  readonly baseSeq: number
  /** Ordered next-step candidates (one or more). */
  readonly suggestions: readonly NextUpCandidate[]
  /** Exact auxiliary LLM route. */
  readonly route?: { readonly provider: string; readonly model: string }
  /**
   * Composer shortcut that accepts the selected candidate into the draft (for
   * example `Tab` or `Alt+Slash`), as configured on the host plugin.
   */
  readonly acceptKey: string
}

/** Progressive preview while the auxiliary model is still streaming. */
export interface NextUpPreview {
  /** Completed turn whose completion this preview answers. */
  readonly turn: number
  /** Seq of the last model-visible message the transcript was built from. */
  readonly baseSeq: number
  /** Candidate lines parsed so far (completed lines plus the in-flight tail). */
  readonly suggestions: readonly NextUpPreviewCandidate[]
  /** Exact auxiliary LLM route. */
  readonly route?: { readonly provider: string; readonly model: string }
  /** Shortcut that will accept the final suggestion (same as `acceptKey`). */
  readonly acceptKey: string
}

/** The value the browser read endpoint returned before this fork existed. */
export type NextUpProjection = NextUpSuggestion | null

/**
 * One model-visible user/assistant exchange retained for the suggestion
 * transcript, with the log attribution needed to bound and cite it.
 */
export interface NextUpTranscriptEntry {
  /** Log seq of the source `user/message` or `assistant/message` event. */
  readonly seq: number
  /** Speaker of the retained message. */
  readonly role: 'user' | 'assistant'
  /** Rendered, redacted, single-line text. */
  readonly text: string
  /** Turn this message belongs to (`0` before the first `turn/start`). */
  readonly turn: number
}

/**
 * One tool invocation observed in the retained window. Only the tool name,
 * call id, and outcome are kept — never raw arguments or raw outputs — so the
 * suggestion prompt can say what happened without exporting tool results.
 */
export interface NextUpToolActivityEntry {
  /** Log seq of the source `tool/call` or `tool/result` event (last update). */
  readonly seq: number
  /** Turn the tool call belongs to. */
  readonly turn: number
  /** Call identity pairing `tool/call` and `tool/result`. */
  readonly callId: string
  /** Registered tool name. */
  readonly name: string
  /** `called` until a result arrives, then `ok` or `failed`. */
  readonly status: 'called' | 'ok' | 'failed'
  /** Stable failure code when the result carried one. */
  readonly errorCode?: string
  /** Bounded, redacted excerpt of the tool arguments (never stored raw). */
  readonly input?: string
  /** Bounded, redacted excerpt of the tool result text (never stored raw). */
  readonly output?: string
}

/** The current goal snapshot retained for advisor context (bounded and redacted). */
export interface NextUpGoalContext {
  /** Goal objective text. */
  readonly objective: string
  /** Lifecycle phase reported by the goal projection (for example active/paused). */
  readonly phase: string
}

/** One current todo item retained for advisor context. */
export interface NextUpTodoItem {
  /** Task text. */
  readonly content: string
  /** Lifecycle state from the latest `todo/write` snapshot. */
  readonly status: 'pending' | 'in_progress' | 'completed'
}

/** Session-level planning context shown to the advisor (mixed mode only). */
export interface NextUpSessionContext {
  /** Latest goal snapshot, or null when no goal / cleared. */
  readonly goal: NextUpGoalContext | null
  /** Whether the session is currently in plan mode. */
  readonly planActive: boolean
  /** Latest todo snapshot, bounded and redacted. */
  readonly todos: readonly NextUpTodoItem[]
}

/**
 * Optional task-level context supplied by the next-step board for one
 * generation. This is request-scoped, untrusted input; the host normalizes,
 * redacts and bounds every field before framing the prompt.
 */
export interface NextUpTaskContext {
  /** Bounded task title. */
  readonly title?: string
  /** Task goal / success condition, bounded and redacted. */
  readonly goal?: string
  /** First unfinished milestone, bounded and redacted. */
  readonly milestone?: string
  /** Acceptance criteria, bounded and redacted. */
  readonly acceptanceCriteria?: string
  /** Up to a bounded number of unfinished subtasks / todo items. */
  readonly openSubtasks?: readonly string[]
  /** Completed todo count from the task's session checklist, when known. */
  readonly todoDone?: number
  /** Total todo count from the task's session checklist, when known. */
  readonly todoTotal?: number
  /** Board progress (0-100) only when the board reports a numeric value. */
  readonly progress?: number
}

/**
 * Host-only fold state backing the suggestion transcript. DSH >= 0.2.0
 * deprecates synchronous session-history reads for new production callers, so
 * the plugin reconstructs what it needs from committed events instead of
 * scanning `session.events`.
 */
export interface NextUpTranscriptState {
  /** Turn number of the newest `turn/end` seen, or `0` before any completes. */
  readonly lastCompletedTurn: number
  /** Turn-start seq per turn, oldest first (bounds the transcript window). */
  readonly turnStarts: readonly { readonly turn: number; readonly seq: number }[]
  /** Retained model-visible pairs, oldest first, bounded by a fixed window. */
  readonly entries: readonly NextUpTranscriptEntry[]
  /** Retained tool-activity summaries, oldest first, bounded by a fixed window. */
  readonly tools: readonly NextUpToolActivityEntry[]
  /** Newest suggestion record turn, or `-1`; the dedupe cursor. */
  readonly lastSuggestedTurn: number
  /** Bounded goal / plan-mode / todo context from the latest session events. */
  readonly context: NextUpSessionContext
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /**
     * Host-only transcript fold. Never client-visible: the retained text is
     * consumed on the host to build the bounded auxiliary request.
     */
    nextUpTranscript: NextUpTranscriptState
  }
}

/**
 * Host-only transcript fold for the nextup capability.
 *
 * DSH >= 0.2.0 deprecates synchronous reads of arbitrary Session event
 * history for new production callers, so this module reconstructs the
 * model-visible transcript and a privacy-preserving tool-activity summary as
 * projection state maintained incrementally from newly committed events.
 *
 * The fold retains only what suggestion generation reads: the newest completed
 * turns, the turn-start seq that bounds them, the redacted user/assistant
 * pairs, and tool call names/outcomes (never raw arguments or raw outputs).
 * @module dsh-nextup/transcript
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
// dsh >= 0.2.3-alpha.3 retired the /surface outlet: deriveEventMessage is
// exported from the dsh-session root (importing the old subpath fails at
// loader time).
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { Message } from '@deepseek-ai/dsh-llm'
import type {
  NextUpGoalContext, NextUpTodoItem, NextUpToolActivityEntry, NextUpTranscriptEntry,
  NextUpTranscriptState,
} from './types.ts'
import {
  redactSecretsWithStatus, sanitizeSuggestion, TEXT_WITHHELD, TOOL_DETAIL_WITHHELD,
} from './sanitize.ts'

/**
 * Retained-turn window for the fold. The transcript builder only ever reads
 * the last `maxRecentTurns` completed turns, so the fold keeps a little more
 * and drops the rest as the session advances.
 */
export const TRANSCRIPT_RETAINED_TURNS = 4

/** Hard cap on retained tool-activity rows, independent of the turn window. */
export const TOOL_ACTIVITY_RETAINED = 64

/** Bound on each retained tool argument/result excerpt (redacted, single-line). */
export const TOOL_DETAIL_MAX_CHARS = 300

/** Bound on the retained goal objective and each todo item. */
export const CONTEXT_GOAL_MAX_CHARS = 280
export const CONTEXT_TODO_MAX_CHARS = 160

/** Bound on the number of retained todo items. */
export const CONTEXT_TODO_MAX_ITEMS = 12

/** The empty fold: no completed turn, no retained pair, no prior suggestion. */
export const EMPTY_TRANSCRIPT_STATE: NextUpTranscriptState = Object.freeze({
  lastCompletedTurn: 0,
  turnStarts: [],
  entries: [],
  tools: [],
  lastSuggestedTurn: -1,
  context: {
    goal: null,
    planActive: false,
    todos: [],
  },
})

/** Render a message's text blocks; non-text blocks contribute nothing. */
function renderMessageText(message: Message): string {
  let out = ''
  for (const block of message.content) {
    if (block.type === 'text') out += block.text
  }
  return out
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

/** Whether a runtime value is a plain record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Sanitize, redact, and bound one context string; undefined when unusable. */
function contextText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = sanitizeSuggestion(withholdOnUnclosedQuote(value, TEXT_WITHHELD), maxChars).text
  return clean === '' ? undefined : clean
}

/** Fold a `todo/write` whole-list snapshot into session context. */
function foldTodoWrite(
  state: NextUpTranscriptState,
  event: SessionEvent,
): NextUpTranscriptState {
  const data = (event as unknown as { readonly data?: unknown }).data
  const rawItems = isRecord(data) ? data.todos : undefined
  if (!Array.isArray(rawItems)) return state
  const todos: NextUpTodoItem[] = []
  for (const raw of rawItems) {
    if (todos.length >= CONTEXT_TODO_MAX_ITEMS) break
    if (!isRecord(raw)) continue
    const status = raw.status === 'pending' || raw.status === 'in_progress' || raw.status === 'completed'
      ? raw.status
      : undefined
    const content = contextText(raw.content, CONTEXT_TODO_MAX_CHARS)
    if (status === undefined || content === undefined) continue
    todos.push({ content, status })
  }
  const previous = state.context.todos
  if (previous.length === todos.length && previous.every((item, index) => (
    item.content === todos[index]?.content && item.status === todos[index]?.status
  ))) return state
  return { ...state, context: { ...state.context, todos } }
}

/** Fold the latest `plan/mode` active flag into session context. */
function foldPlanMode(
  state: NextUpTranscriptState,
  event: SessionEvent,
): NextUpTranscriptState {
  const data = (event as unknown as { readonly data?: unknown }).data
  const active = isRecord(data) ? data.active : undefined
  if (typeof active !== 'boolean' || active === state.context.planActive) return state
  return { ...state, context: { ...state.context, planActive: active } }
}

/** Fold a `goal/change` snapshot (or clear) into session context. */
function foldGoalChange(
  state: NextUpTranscriptState,
  event: SessionEvent,
): NextUpTranscriptState {
  const data = (event as unknown as { readonly data?: unknown }).data
  if (!isRecord(data)) return state
  if (data.operation === 'clear') {
    if (state.context.goal === null) return state
    return { ...state, context: { ...state.context, goal: null } }
  }
  const rawGoal = data.goal
  if (!isRecord(rawGoal)) return state
  const objective = contextText(rawGoal.objective, CONTEXT_GOAL_MAX_CHARS)
  const phase = typeof rawGoal.phase === 'string'
    ? sanitizeSuggestion(rawGoal.phase, 32).text
    : ''
  if (objective === undefined || phase === '') return state
  const goal: NextUpGoalContext = { objective, phase }
  const previous = state.context.goal
  if (previous?.objective === goal.objective && previous.phase === goal.phase) return state
  return { ...state, context: { ...state.context, goal } }
}

/**
 * The retained entry for one user/assistant message event, or `undefined` when
 * the event carries nothing the suggestion prompt may see. Harness-injected
 * context is excluded: only `source.kind === 'user'` counts as genuine input.
 */
function retainedEntry(
  event: SessionEvent & { readonly type: 'user/message' | 'assistant/message' },
  turn: number,
): NextUpTranscriptEntry | undefined {
  const message = deriveEventMessage(event)
  if (message === null) return undefined
  const text = renderMessageText(message).trim()
  if (text.length === 0) return undefined
  if (message.role === 'user' && (message.source as { kind?: unknown }).kind !== 'user') return undefined
  return {
    seq: event.seq,
    role: message.role === 'user' ? 'user' : 'assistant',
    text: withholdOnUnclosedQuote(text, TEXT_WITHHELD),
    turn,
  }
}

/** Drop turn-start rows older than the retained window. */
function trimTurnStarts(
  turnStarts: readonly { readonly turn: number; readonly seq: number }[],
): readonly { readonly turn: number; readonly seq: number }[] {
  const cutoff = turnStarts.length - (TRANSCRIPT_RETAINED_TURNS + 1)
  return cutoff > 0 ? turnStarts.slice(cutoff) : turnStarts
}

/** Keep the newest tool rows bounded by count. */
function trimTools(
  tools: readonly NextUpToolActivityEntry[],
): readonly NextUpToolActivityEntry[] {
  return tools.length > TOOL_ACTIVITY_RETAINED ? tools.slice(tools.length - TOOL_ACTIVITY_RETAINED) : tools
}

/** Redact, flatten, and bound one tool argument/result excerpt. */
function toolDetail(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const clean = withholdOnUnclosedQuote(text, TOOL_DETAIL_WITHHELD).replace(/\s+/g, ' ').trim()
  if (clean === '') return undefined
  const chars = Array.from(clean)
  return chars.length > TOOL_DETAIL_MAX_CHARS
    ? `${chars.slice(0, TOOL_DETAIL_MAX_CHARS - 3).join('')}...`
    : clean
}

/** Extract the visible text of a committed tool result message. */
function toolResultText(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const content = (message as { readonly content?: unknown }).content
  if (!Array.isArray(content)) return undefined
  let out = ''
  for (const block of content) {
    if (typeof block === 'object' && block !== null
      && (block as { readonly type?: unknown }).type === 'text'
      && typeof (block as { readonly text?: unknown }).text === 'string') {
      out += (block as { readonly text: string }).text
    }
  }
  return out
}

/** Fold a committed `tool/call` event: remember the name until its result lands. */
function foldToolCall(
  state: NextUpTranscriptState,
  event: SessionEvent & { readonly type: 'tool/call' },
): NextUpTranscriptState {
  const callId = String(event.data.callId)
  // A duplicate call id is not expected, but replacing the earlier row keeps
  // the table keyed by call identity if a writer ever repeats one.
  const existing = state.tools.findIndex(item => item.callId === callId)
  const input = toolDetail(event.data.arguments)
  const entry: NextUpToolActivityEntry = {
    seq: event.seq,
    turn: event.data.turn,
    callId,
    name: event.data.name,
    status: 'called',
    ...(input !== undefined ? { input } : {}),
  }
  const tools = existing === -1
    ? trimTools([...state.tools, entry])
    : trimTools(state.tools.map((item, index) => (index === existing ? entry : item)))
  return { ...state, tools }
}

/** Fold a committed `tool/result` event: pair it with its call by call id. */
function foldToolResult(
  state: NextUpTranscriptState,
  event: SessionEvent & { readonly type: 'tool/result' },
): NextUpTranscriptState {
  const message = event.data.message as { readonly isError?: boolean } | undefined
  const error = event.data.error as { readonly code?: string } | undefined
  const output = toolDetail(toolResultText(event.data.message)
    ?? (event.data.error as { readonly reason?: string } | undefined)?.reason)
  const failed = message?.isError === true || error !== undefined
  const status = failed ? 'failed' : 'ok'
  const errorCode = error?.code
  const callId = String((message as { readonly toolCallId?: string } | undefined)?.toolCallId ?? '')
  const existing = callId === '' ? -1 : state.tools.findIndex(item => item.callId === callId)
  if (existing === -1) {
    // No call event in the retained window (e.g. the window opened between the
    // call and its result): retain the outcome with a placeholder name so the
    // activity still appears in the prompt.
    const entry: NextUpToolActivityEntry = {
      seq: event.seq,
      turn: event.data.turn,
      callId,
      name: 'tool',
      status,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(output !== undefined ? { output } : {}),
    }
    return { ...state, tools: trimTools([...state.tools, entry]) }
  }
  const tools = trimTools(state.tools.map((item, index) => (index === existing
    ? {
      ...item,
      seq: event.seq,
      status,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(output !== undefined ? { output } : {}),
    }
    : item)))
  return { ...state, tools }
}

/**
 * Pure transition for the `nextUpTranscript` unit: fold one committed event
 * into the retained transcript state. Returns the same reference for every
 * event the unit does not retain, which keeps the projection drive's
 * `Object.is` gate cheap.
 * @param state - the fold covering all prior events.
 * @param event - the next committed session event.
 * @returns the next state (same reference when the event is not retained).
 */
export function applyTranscriptProjection(
  state: NextUpTranscriptState,
  event: SessionEvent,
): NextUpTranscriptState {
  const eventType = (event as unknown as { readonly type: string }).type
  if (eventType === 'todo/write') return foldTodoWrite(state, event)
  if (eventType === 'plan/mode') return foldPlanMode(state, event)
  if (eventType === 'goal/change') return foldGoalChange(state, event)
  switch (event.type) {
    case 'turn/start':
      return {
        ...state,
        turnStarts: trimTurnStarts([...state.turnStarts, { turn: event.data.turn, seq: event.seq }]),
      }
    case 'turn/end': {
      const completed = { ...state, lastCompletedTurn: event.data.turn }
      const cutoffTurn = Math.max(1, event.data.turn - TRANSCRIPT_RETAINED_TURNS + 1)
      const kept = state.entries.filter(entry => entry.turn >= cutoffTurn)
      const keptTools = state.tools.filter(tool => tool.turn >= cutoffTurn)
      if (kept.length === state.entries.length && keptTools.length === state.tools.length) return completed
      return {
        ...completed,
        ...(kept.length === state.entries.length ? {} : { entries: kept }),
        ...(keptTools.length === state.tools.length ? {} : { tools: keptTools }),
      }
    }
    case 'user/message':
    case 'assistant/message': {
      const entry = retainedEntry(event, state.lastCompletedTurn + 1)
      if (entry === undefined) return state
      return { ...state, entries: [...state.entries, entry] }
    }
    case 'tool/call':
      return foldToolCall(state, event)
    case 'tool/result':
      return foldToolResult(state, event)
    default:
      return state
  }
}

/**
 * Optional task-level planning context supplied by the next-step board.
 *
 * This is untrusted request data: every field is type-checked, redacted and
 * bounded before it reaches a prompt. It is not stored in the session log or
 * suggestion record.
 * @module dsh-nextup/task-context
 */

import { sanitizeSuggestion, TEXT_WITHHELD } from './sanitize.ts'
import { withholdOnUnclosedQuote } from './transcript.ts'
import type { NextUpTaskContext } from './types.ts'

/** Hard bounds for one board-supplied task context. */
export const TASK_CONTEXT_LIMITS = Object.freeze({
  title: 200,
  goal: 800,
  milestone: 400,
  acceptanceCriteria: 800,
  openSubtasks: 12,
  openSubtask: 240,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Sanitize, redact and bound one context string; undefined when unusable. */
function taskText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = sanitizeSuggestion(withholdOnUnclosedQuote(value, TEXT_WITHHELD), maxChars).text
  return clean === '' ? undefined : clean
}

/**
 * Normalize an untrusted task context request field.
 * @param raw - the incoming `taskContext` value.
 * @returns a redacted, bounded context, or undefined when it has no usable field.
 */
export function normalizeNextUpTaskContext(raw: unknown): NextUpTaskContext | undefined {
  if (!isRecord(raw)) return undefined
  const context: {
    title?: string
    goal?: string
    milestone?: string
    acceptanceCriteria?: string
    openSubtasks?: readonly string[]
    todoDone?: number
    todoTotal?: number
    progress?: number
  } = {}
  const title = taskText(raw.title, TASK_CONTEXT_LIMITS.title)
  if (title !== undefined) context.title = title
  const goal = taskText(raw.goal, TASK_CONTEXT_LIMITS.goal)
  if (goal !== undefined) context.goal = goal
  const milestone = taskText(raw.milestone, TASK_CONTEXT_LIMITS.milestone)
  if (milestone !== undefined) context.milestone = milestone
  const acceptanceCriteria = taskText(raw.acceptanceCriteria, TASK_CONTEXT_LIMITS.acceptanceCriteria)
  if (acceptanceCriteria !== undefined) context.acceptanceCriteria = acceptanceCriteria
  if (Array.isArray(raw.openSubtasks)) {
    const openSubtasks: string[] = []
    for (const item of raw.openSubtasks) {
      if (openSubtasks.length >= TASK_CONTEXT_LIMITS.openSubtasks) break
      const text = taskText(item, TASK_CONTEXT_LIMITS.openSubtask)
      if (text !== undefined) openSubtasks.push(text)
    }
    if (openSubtasks.length > 0) context.openSubtasks = openSubtasks
  }
  const todoDone = raw.todoDone
  const todoTotal = raw.todoTotal
  if (typeof todoDone === 'number' && typeof todoTotal === 'number'
    && Number.isSafeInteger(todoDone) && Number.isSafeInteger(todoTotal)
    && todoTotal >= 1 && todoDone >= 0 && todoDone <= todoTotal) {
    context.todoDone = todoDone
    context.todoTotal = todoTotal
  }
  if (typeof raw.progress === 'number' && Number.isFinite(raw.progress)) {
    context.progress = Math.max(0, Math.min(100, Math.round(raw.progress)))
  }
  return Object.keys(context).length > 0 ? context : undefined
}

/**
 * Extract the optional `taskContext` request field. `present: false` means the
 * caller did not mention the field (keep existing context); an object means set
 * it; an explicit null or invalid value means clear it.
 * @param body - decoded HTTP request body.
 * @returns whether the field was present and its normalized context.
 */
export function taskContextFieldOf(body: unknown): {
  readonly present: boolean
  readonly context: NextUpTaskContext | null
} {
  if (!isRecord(body) || !Object.hasOwn(body, 'taskContext')) return { present: false, context: null }
  const raw = body.taskContext
  if (raw === null) return { present: true, context: null }
  return { present: true, context: normalizeNextUpTaskContext(raw) ?? null }
}

/** Frame the optional task context as one labelled prompt block. */
export function frameNextUpTaskContext(context: NextUpTaskContext): string {
  const lines = ['[Task Context]']
  if (context.title !== undefined) lines.push('Title: ' + context.title)
  if (context.goal !== undefined) lines.push('Goal: ' + context.goal)
  if (context.milestone !== undefined) lines.push('Current milestone: ' + context.milestone)
  if (context.acceptanceCriteria !== undefined) lines.push('Acceptance criteria: ' + context.acceptanceCriteria)
  if (context.openSubtasks !== undefined && context.openSubtasks.length > 0) {
    lines.push('Unfinished subtasks/todos:')
    for (const step of context.openSubtasks) lines.push('- ' + step)
  }
  if (context.todoTotal !== undefined && context.todoDone !== undefined) {
    lines.push('Todo progress: ' + context.todoDone + '/' + context.todoTotal + ' completed')
  }
  if (context.progress !== undefined) lines.push('Board progress: ' + context.progress + '%')
  return lines.join('\n')
}

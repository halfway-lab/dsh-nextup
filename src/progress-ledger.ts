/**
 * Durable board-progress ledger.
 *
 * The board supplies an already-normalized Task Context snapshot (title, goal,
 * milestone, acceptance criteria, open subtasks, todo/progress counts). This
 * module stores only *changes* between consecutive snapshots, so a completed
 * step is visible in the next prompt even after a host restart. It is pure
 * data: no DSH imports and no session-log writes.
 * @module dsh-nextup/progress-ledger
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { NextUpTaskContext } from './types.ts'

/** Retain this many newest observations per session (oldest are dropped). */
export const NEXTUP_PROGRESS_MAX_OBSERVATIONS = 20

/** Difference between the previous and the newest board Task Context snapshot. */
export interface NextUpProgressChange {
  readonly progressFrom: number | null
  readonly progressTo: number | null
  readonly todoDoneFrom: number | null
  readonly todoDoneTo: number | null
  readonly todoTotalFrom: number | null
  readonly todoTotalTo: number | null
  /** Texts removed from the bounded open-subtask list since the previous snapshot. */
  readonly removedOpenSubtasks: readonly string[]
  /** Texts added to the bounded open-subtask list since the previous snapshot. */
  readonly addedOpenSubtasks: readonly string[]
  readonly milestoneFrom: string | null
  readonly milestoneTo: string | null
  readonly titleChanged: boolean
  readonly goalChanged: boolean
  readonly acceptanceCriteriaChanged: boolean
}

/** One observed Task Context snapshot and its delta from the previous one. */
export interface NextUpProgressObservation {
  readonly at: number
  readonly taskContext: NextUpTaskContext
  /** Absent on the first snapshot, or when only untracked fields changed. */
  readonly change?: NextUpProgressChange
}

/** Durable per-session progress history (small, newest observations kept). */
export interface NextUpProgressLedger {
  readonly version: 1
  readonly sessionId: string
  readonly observations: readonly NextUpProgressObservation[]
}

const taskContextSchema = z.object({
  title: z.string().max(200).optional(),
  goal: z.string().max(800).optional(),
  milestone: z.string().max(400).optional(),
  acceptanceCriteria: z.string().max(800).optional(),
  openSubtasks: z.array(z.string().max(240)).max(12).optional(),
  todoDone: z.number().int().nonnegative().optional(),
  todoTotal: z.number().int().nonnegative().optional(),
  progress: z.number().int().min(0).max(100).optional(),
})

const progressChangeSchema = z.object({
  progressFrom: z.number().int().min(0).max(100).nullable(),
  progressTo: z.number().int().min(0).max(100).nullable(),
  todoDoneFrom: z.number().int().nonnegative().nullable(),
  todoDoneTo: z.number().int().nonnegative().nullable(),
  todoTotalFrom: z.number().int().nonnegative().nullable(),
  todoTotalTo: z.number().int().nonnegative().nullable(),
  removedOpenSubtasks: z.array(z.string()).max(12),
  addedOpenSubtasks: z.array(z.string()).max(12),
  milestoneFrom: z.string().max(400).nullable(),
  milestoneTo: z.string().max(400).nullable(),
  titleChanged: z.boolean(),
  goalChanged: z.boolean(),
  acceptanceCriteriaChanged: z.boolean(),
})

const observationSchema = z.object({
  at: z.number().int().nonnegative(),
  taskContext: taskContextSchema,
  change: progressChangeSchema.optional(),
})

/** Durable-boundary schema for one per-session progress ledger. */
export const nextUpProgressLedgerSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1).max(512),
  observations: z.array(observationSchema).min(1).max(NEXTUP_PROGRESS_MAX_OBSERVATIONS),
}) as unknown as z.ZodType<NextUpProgressLedger>

/** Stable per-record storage key (the domain key alphabet is restricted). */
export function progressStorageKey(sessionId: string): string {
  return 'pg-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 32)
}

/** Canonical comparison form, independent of object key insertion order. */
function canonicalTaskContext(context: NextUpTaskContext): string {
  return JSON.stringify([
    context.title ?? null,
    context.goal ?? null,
    context.milestone ?? null,
    context.acceptanceCriteria ?? null,
    context.openSubtasks ?? [],
    context.todoDone ?? null,
    context.todoTotal ?? null,
    context.progress ?? null,
  ])
}

/** True when the board supplied exactly the same normalized task context. */
export function sameTaskContext(left: NextUpTaskContext, right: NextUpTaskContext): boolean {
  return canonicalTaskContext(left) === canonicalTaskContext(right)
}

function differenceFrom(left: readonly string[], right: readonly string[]): string[] {
  const rightSet = new Set(right)
  return left.filter(item => !rightSet.has(item))
}

/**
 * Describe the observable delta between two normalized snapshots. Only actual
 * differences are included; absent numeric fields stay null rather than
 * becoming invented zeroes.
 */
export function progressChangeOf(before: NextUpTaskContext, after: NextUpTaskContext): NextUpProgressChange | undefined {
  if (sameTaskContext(before, after)) return undefined
  const beforeSubtasks = before.openSubtasks ?? []
  const afterSubtasks = after.openSubtasks ?? []
  return {
    progressFrom: before.progress ?? null,
    progressTo: after.progress ?? null,
    todoDoneFrom: before.todoDone ?? null,
    todoDoneTo: after.todoDone ?? null,
    todoTotalFrom: before.todoTotal ?? null,
    todoTotalTo: after.todoTotal ?? null,
    removedOpenSubtasks: differenceFrom(beforeSubtasks, afterSubtasks),
    addedOpenSubtasks: differenceFrom(afterSubtasks, beforeSubtasks),
    milestoneFrom: before.milestone ?? null,
    milestoneTo: after.milestone ?? null,
    titleChanged: (before.title ?? '') !== (after.title ?? ''),
    goalChanged: (before.goal ?? '') !== (after.goal ?? ''),
    acceptanceCriteriaChanged: (before.acceptanceCriteria ?? '') !== (after.acceptanceCriteria ?? ''),
  }
}

/**
 * Append one observed snapshot only when it differs from the newest one.
 * @returns the new ledger, or undefined when the snapshot is unchanged.
 * @param ledger - the current durable ledger, when one exists.
 * @param sessionId - owning session.
 * @param taskContext - normalized board Task Context snapshot.
 * @param at - epoch milliseconds (injected for deterministic tests).
 */
export function appendProgressObservation(
  ledger: NextUpProgressLedger | undefined,
  sessionId: string,
  taskContext: NextUpTaskContext,
  at: number,
): NextUpProgressLedger | undefined {
  const previous = ledger?.observations[ledger.observations.length - 1]
  if (previous !== undefined && sameTaskContext(previous.taskContext, taskContext)) return undefined
  const change = previous === undefined ? undefined : progressChangeOf(previous.taskContext, taskContext)
  const observation: NextUpProgressObservation = change === undefined
    ? { at, taskContext }
    : { at, taskContext, change }
  const observations = [...(ledger?.observations.slice(-(NEXTUP_PROGRESS_MAX_OBSERVATIONS - 1)) ?? []), observation]
  return { version: 1, sessionId, observations }
}

function numberTransition(label: string, from: number | null, to: number | null, suffix = ''): string | undefined {
  if (from === null && to === null) return undefined
  if (from === to) return undefined
  return label + ': ' + (from === null ? '?' : String(from)) + suffix + ' → ' + (to === null ? '?' : String(to)) + suffix
}

/** Render the newest observed change as a compact prompt block, when present. */
export function frameProgressLedger(ledger: NextUpProgressLedger | undefined): string | undefined {
  const observation = ledger?.observations[ledger.observations.length - 1]
  const change = observation?.change
  if (change === undefined) return undefined
  const parts: string[] = []
  const progress = numberTransition('Board progress', change.progressFrom, change.progressTo, '%')
  if (progress !== undefined) parts.push(progress)
  const todoDone = numberTransition('Todo progress', change.todoDoneFrom, change.todoDoneTo)
  const todoTotal = numberTransition('Todo total', change.todoTotalFrom, change.todoTotalTo)
  if (todoDone !== undefined) parts.push(todoDone)
  if (todoTotal !== undefined) parts.push(todoTotal)
  if (change.removedOpenSubtasks.length > 0) parts.push('no longer open: ' + change.removedOpenSubtasks.map(text => JSON.stringify(text)).join(', '))
  if (change.addedOpenSubtasks.length > 0) parts.push('newly open: ' + change.addedOpenSubtasks.map(text => JSON.stringify(text)).join(', '))
  if (change.milestoneFrom !== change.milestoneTo) parts.push('milestone: ' + (change.milestoneFrom === null ? '—' : change.milestoneFrom) + ' → ' + (change.milestoneTo === null ? '—' : change.milestoneTo))
  if (change.titleChanged) parts.push('title changed')
  if (change.goalChanged) parts.push('goal changed')
  if (change.acceptanceCriteriaChanged) parts.push('acceptance criteria changed')
  if (parts.length === 0) return undefined
  return [
    '[Board Progress]',
    'Observed difference between the previous and current board Task Context snapshots (from the board, not model inference):',
    parts.join('; '),
    'Use this only as evidence of what changed. The current [Task Context] is authoritative; do not repeat work that is no longer open.',
  ].join('\n')
}

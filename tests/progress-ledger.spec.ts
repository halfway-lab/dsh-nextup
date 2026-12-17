import { describe, expect, it } from 'vitest'
import {
  NEXTUP_PROGRESS_MAX_OBSERVATIONS,
  appendProgressObservation,
  frameProgressLedger,
  nextUpProgressLedgerSchema,
  progressChangeOf,
  progressStorageKey,
  sameTaskContext,
} from '../src/progress-ledger.ts'
import type { NextUpTaskContext } from '../src/types.ts'

const before: NextUpTaskContext = {
  title: 'Ship progress ledger',
  goal: 'Make next steps goal-driven',
  milestone: 'Record the first snapshot',
  acceptanceCriteria: 'A changed snapshot is retained',
  openSubtasks: ['Add parser', 'Add prompt test'],
  todoDone: 1,
  todoTotal: 3,
  progress: 40,
}
const after: NextUpTaskContext = {
  title: 'Ship progress ledger',
  goal: 'Make next steps goal-driven',
  milestone: 'Feed the delta into the prompt',
  acceptanceCriteria: 'A changed snapshot is retained and shown',
  openSubtasks: ['Add prompt test', 'Add README'],
  todoDone: 2,
  todoTotal: 3,
  progress: 60,
}

describe('progress ledger', () => {
  it('stores one initial observation and ignores a repeated identical snapshot', () => {
    const ledger = appendProgressObservation(undefined, 'session-a', before, 1000)
    expect(ledger?.observations).toHaveLength(1)
    expect(ledger?.observations[0]?.taskContext).toEqual(before)
    expect(ledger?.observations[0]?.change).toBeUndefined()
    expect(appendProgressObservation(ledger, 'session-a', before, 2000)).toBeUndefined()
    expect(sameTaskContext(before, before)).toBe(true)
    expect(nextUpProgressLedgerSchema.safeParse(ledger).success).toBe(true)
  })

  it('records the observable delta between consecutive snapshots without inventing zeroes', () => {
    const ledger = appendProgressObservation(undefined, 'session-a', before, 1000)!
    const next = appendProgressObservation(ledger, 'session-a', after, 2000)!
    expect(next.observations).toHaveLength(2)
    expect(next.observations[1]?.change).toEqual({
      progressFrom: 40, progressTo: 60,
      todoDoneFrom: 1, todoDoneTo: 2,
      todoTotalFrom: 3, todoTotalTo: 3,
      removedOpenSubtasks: ['Add parser'],
      addedOpenSubtasks: ['Add README'],
      milestoneFrom: 'Record the first snapshot',
      milestoneTo: 'Feed the delta into the prompt',
      titleChanged: false,
      goalChanged: false,
      acceptanceCriteriaChanged: true,
    })
    expect(progressChangeOf(before, before)).toBeUndefined()
    expect(progressChangeOf({}, {})).toBeUndefined()
    expect(progressChangeOf({}, { progress: 20 })).toMatchObject({
      progressFrom: null, progressTo: 20, todoDoneFrom: null, todoDoneTo: null,
    })
  })

  it('frames the newest delta as a Board Progress prompt block and stays silent without a change', () => {
    const ledger = appendProgressObservation(undefined, 'session-a', before, 1000)!
    expect(frameProgressLedger(ledger)).toBeUndefined()
    const next = appendProgressObservation(ledger, 'session-a', after, 2000)!
    const block = frameProgressLedger(next)!
    expect(block).toContain('[Board Progress]')
    expect(block).toContain('Board progress: 40% → 60%')
    expect(block).toContain('Todo progress: 1 → 2')
    expect(block).toContain('no longer open: "Add parser"')
    expect(block).toContain('newly open: "Add README"')
    expect(block).toContain('milestone: Record the first snapshot → Feed the delta into the prompt')
    expect(block).toContain('acceptance criteria changed')
    expect(block).not.toContain('goal changed')
    expect(block).toContain('current [Task Context] is authoritative')
  })

  it('bounds its history to the newest observations and uses a deterministic safe storage key', () => {
    let ledger = appendProgressObservation(undefined, 'session-a', { progress: 0 }, 1000)
    for (let i = 1; i <= 24; i += 1) {
      ledger = appendProgressObservation(ledger, 'session-a', { progress: i }, 1000 + i)
    }
    expect(ledger?.observations).toHaveLength(NEXTUP_PROGRESS_MAX_OBSERVATIONS)
    expect(ledger?.observations[0]?.taskContext.progress).toBe(5)
    expect(ledger?.observations.at(-1)?.taskContext.progress).toBe(24)
    expect(ledger?.observations.at(-1)?.change).toMatchObject({ progressFrom: 23, progressTo: 24 })
    expect(progressStorageKey('session-a')).toMatch(/^pg-[0-9a-f]{32}$/)
    expect(progressStorageKey('session-a')).toBe(progressStorageKey('session-a'))
    expect(progressStorageKey('session-a')).not.toBe(progressStorageKey('session-b'))
  })
})

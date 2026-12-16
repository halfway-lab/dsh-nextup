import { describe, expect, it } from 'vitest'
import {
  frameNextUpTaskContext, normalizeNextUpTaskContext, taskContextFieldOf, TASK_CONTEXT_LIMITS,
} from '../src/task-context.ts'

describe('NextUp task context', () => {
  it('normalizes and sanitizes board-supplied task fields', () => {
    const token = 'ghp_' + 'A'.repeat(40)
    const context = normalizeNextUpTaskContext({
      title: '  Ship goal-driven advice  ',
      goal: 'Goal with secret ' + token + ' end',
      milestone: 'Wire context',
      acceptanceCriteria: 'Next step has a completion criterion',
      openSubtasks: [' First step ', '', 42, 'Second step'],
      todoDone: 1,
      todoTotal: 3,
      progress: 40.4,
    })
    expect(context).toEqual({
      title: 'Ship goal-driven advice',
      goal: expect.stringContaining('<github-token>'),
      milestone: 'Wire context',
      acceptanceCriteria: 'Next step has a completion criterion',
      openSubtasks: ['First step', 'Second step'],
      todoDone: 1,
      todoTotal: 3,
      progress: 40,
    })
    expect(context?.goal).not.toContain(token)
    expect(normalizeNextUpTaskContext({})).toBeUndefined()
    expect(normalizeNextUpTaskContext(null)).toBeUndefined()
    expect(normalizeNextUpTaskContext([])).toBeUndefined()
    expect(normalizeNextUpTaskContext({ todoDone: 2, todoTotal: 1 })).toBeUndefined()
    expect(normalizeNextUpTaskContext({ progress: -10 })).toEqual({ progress: 0 })
    expect(normalizeNextUpTaskContext({ progress: 140 })).toEqual({ progress: 100 })
    expect(normalizeNextUpTaskContext({ progress: Number.NaN })).toBeUndefined()
  })

  it('bounds task text and open subtasks before framing the prompt', () => {
    const long = 'x'.repeat(TASK_CONTEXT_LIMITS.goal + 100)
    const subtasks = Array.from({ length: 20 }, (_, index) => 'step-' + index + '-' + 'y'.repeat(300))
    const context = normalizeNextUpTaskContext({ title: 't'.repeat(500), goal: long, openSubtasks: subtasks })
    expect(Array.from(context?.goal ?? '').length).toBeLessThanOrEqual(TASK_CONTEXT_LIMITS.goal)
    expect(Array.from(context?.title ?? '').length).toBeLessThanOrEqual(TASK_CONTEXT_LIMITS.title)
    expect(context?.openSubtasks).toHaveLength(TASK_CONTEXT_LIMITS.openSubtasks)
    expect(Array.from(context?.openSubtasks?.[0] ?? '').length).toBeLessThanOrEqual(TASK_CONTEXT_LIMITS.openSubtask)
    expect(taskContextFieldOf({})).toEqual({ present: false, context: null })
    expect(taskContextFieldOf({ taskContext: null })).toEqual({ present: true, context: null })
    expect(taskContextFieldOf({ taskContext: 'bad' })).toEqual({ present: true, context: null })
    expect(taskContextFieldOf({ taskContext: { goal: 'Goal' } })).toEqual({
      present: true, context: { goal: 'Goal' },
    })
  })

  it('frames the task plan as a distinct prompt block', () => {
    const framed = frameNextUpTaskContext({
      title: 'Ship task context',
      goal: 'Make next steps goal-driven',
      milestone: 'Wire context into generation',
      acceptanceCriteria: 'A goal-driven suggestion includes a completion criterion',
      openSubtasks: ['Add parser', 'Add prompt test'],
      todoDone: 1,
      todoTotal: 3,
      progress: 40,
    })
    expect(framed).toContain('[Task Context]')
    expect(framed).toContain('Title: Ship task context')
    expect(framed).toContain('Goal: Make next steps goal-driven')
    expect(framed).toContain('Current milestone: Wire context into generation')
    expect(framed).toContain('Acceptance criteria: A goal-driven suggestion includes a completion criterion')
    expect(framed).toContain('Unfinished subtasks/todos:\n- Add parser\n- Add prompt test')
    expect(framed).toContain('Todo progress: 1/3 completed')
    expect(framed).toContain('Board progress: 40%')
  })
})

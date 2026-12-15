/**
 * Multi-candidate parsing and prompt coverage for NextUp (v0.1 + v0.2 mixed mode).
 */
import { describe, expect, it } from 'vitest'
import { finalCandidates, previewCandidates, systemPrompt } from '../src/generate.ts'

describe('previewCandidates', () => {
  it('extracts complete and in-flight lines with list markers stripped', () => {
    const preview = previewCandidates('1. run the tests\n2. commit the fix\n3. open a pr', 3, 40)
    expect(preview.map(candidate => candidate.text)).toEqual(['run the tests', 'commit the fix', 'open a pr'])
    expect(preview.every(candidate => candidate.kind === 'followup')).toBe(true)
  })

  it('caps at maxCandidates, de-duplicates, and drops empty marker fragments', () => {
    expect(previewCandidates('run the tests\n\n1.\nrun the tests\ncommit the fix\npush it', 2, 40))
      .toEqual([
        { text: 'run the tests', kind: 'followup' },
        { text: 'commit the fix', kind: 'followup' },
      ])
  })

  it('truncates an in-flight overlong line to the visible cap for preview', () => {
    const preview = previewCandidates('a'.repeat(50), 3, 10)
    expect(preview).toEqual([{ text: 'a'.repeat(10), kind: 'followup' }])
  })

  it('parses F:/P: prefixes only in mixed mode and leaves untyped lines as follow-ups', () => {
    expect(previewCandidates('F: run the tests\nP: add a failing test for the empty token', 3, 80, 'mixed'))
      .toEqual([
        { text: 'run the tests', kind: 'followup' },
        { text: 'add a failing test for the empty token', kind: 'proactive' },
      ])
    // Without mixed mode the prefix is ordinary text and must not be stripped.
    expect(previewCandidates('F: run the tests', 3, 80)[0]).toEqual({ text: 'F: run the tests', kind: 'followup' })
  })
})

describe('finalCandidates', () => {
  it('parses line-separated candidates, strips markers, dedupes, and filters meta replies', () => {
    const result = finalCandidates(
      'run the tests\n2) commit the fix\n- run the tests\n sounds good \nlooks good\nrun the tests',
      3,
      40,
    )
    expect(result.map(candidate => candidate.text)).toEqual(['run the tests', 'commit the fix'])
    expect(result.every(candidate => candidate.kind === 'followup')).toBe(true)
  })

  it('respects the candidate cap and per-candidate truncation flag', () => {
    const result = finalCandidates(`${'a'.repeat(20)} ${'b'.repeat(20)}\nsecond candidate\nthird candidate\nfourth candidate`, 3, 20)
    expect(result.map(candidate => candidate.text)).toEqual(['a'.repeat(20), 'second candidate', 'third candidate'])
    expect(result[0]?.truncated).toBe(true)
    expect(result[1]?.truncated).toBe(false)
  })

  it('returns an empty list when every line is rejected', () => {
    expect(finalCandidates('no suggestion\nthanks\n', 3, 40)).toEqual([])
  })

  it('mixed mode keeps long multi-sentence proactive suggestions while filtering follow-ups', () => {
    const result = finalCandidates(
      'F: run the tests\n'
      + 'P: Add a failing test for the empty-token branch first, then rerun the suite; otherwise the fix can regress silently.\n'
      + 'P: no suggestion\n'
      + 'F: sounds good\n',
      4,
      200,
      'mixed',
    )
    expect(result).toEqual([
      { text: 'run the tests', truncated: false, kind: 'followup' },
      {
        text: 'Add a failing test for the empty-token branch first, then rerun the suite; otherwise the fix can regress silently.',
        truncated: false,
        kind: 'proactive',
      },
    ])
  })

  it('mixed mode applies the proactive filter to P lines and keeps untyped lines conservative', () => {
    const result = finalCandidates(
      'P: 为失败分支补一个最小复现测试。\nP: (silence — no suggestion)\nthis is a very long untyped follow up sentence that should still be filtered out by the word limit',
      4,
      200,
      'mixed',
    )
    expect(result).toEqual([{ text: '为失败分支补一个最小复现测试。', truncated: false, kind: 'proactive' }])
  })
})

describe('systemPrompt contracts', () => {
  it('keeps the v0.1 follow-up prompt when mode is omitted or explicitly followup', () => {
    const implicit = systemPrompt(40, 'English', 3)
    expect(implicit).toBe(systemPrompt(40, 'English', 3, 'followup'))
    expect(implicit).toContain('up to 3 suggestions, one per line')
    expect(implicit).not.toContain('F (follow-up)')
    expect(systemPrompt(40, '简体中文', 3)).toContain('最多回复 3 条建议，每行一条')
  })

  it('adds the F/P contract in mixed mode', () => {
    const en = systemPrompt(80, 'English', 3, 'mixed')
    expect(en).toContain('F (follow-up)')
    expect(en).toContain('P (proactive)')
    expect(en).toContain('at most 3 lines total')
    expect(en).toContain('Start every line with "F: " or "P: "')
    expect(en).toContain('never invent file names, APIs, or results')
    const zh = systemPrompt(80, '简体中文', 3, 'mixed')
    expect(zh).toContain('F（下一步追问）')
    expect(zh).toContain('P（主动改进）')
    expect(zh).toContain('总共最多输出 3 条')
    expect(zh).toContain('每行以 "F: " 或 "P: " 开头')
  })
})

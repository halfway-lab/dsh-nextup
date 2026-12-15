/**
 * Multi-candidate parsing and prompt coverage for NextUp v0.1.
 */
import { describe, expect, it } from 'vitest'
import { finalCandidates, previewCandidates, systemPrompt } from '../src/generate.ts'

describe('previewCandidates', () => {
  it('extracts complete and in-flight lines with list markers stripped', () => {
    expect(previewCandidates('1. run the tests\n2. commit the fix\n3. open a pr', 3, 40))
      .toEqual(['run the tests', 'commit the fix', 'open a pr'])
  })

  it('caps at maxCandidates, de-duplicates, and drops empty marker fragments', () => {
    expect(previewCandidates('run the tests\n\n1.\nrun the tests\ncommit the fix\npush it', 2, 40))
      .toEqual(['run the tests', 'commit the fix'])
  })

  it('truncates an in-flight overlong line to the visible cap for preview', () => {
    const preview = previewCandidates('a'.repeat(50), 3, 10)
    expect(preview).toEqual(['a'.repeat(10)])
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
})

describe('systemPrompt multi-candidate contract', () => {
  it('asks for one candidate per line when maxCandidates is above one', () => {
    const en = systemPrompt(40, 'English', 3)
    expect(en).toContain('up to 3 suggestions, one per line')
    expect(en).toContain('At most 40 visible characters per suggestion')
    const zh = systemPrompt(40, '简体中文', 3)
    expect(zh).toContain('最多回复 3 条建议，每行一条')
    expect(zh).toContain('每条最多 40 个可见字符')
  })

  it('keeps the single-line contract when maxCandidates is one', () => {
    expect(systemPrompt(40, 'English', 1)).not.toContain('one per line')
    expect(systemPrompt(40, '简体中文', 1)).not.toContain('每行一条')
  })
})

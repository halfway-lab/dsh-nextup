/**
 * Multi-candidate parsing and prompt coverage for NextUp (v0.1 follow-up + v0.3 advisor).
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

  it('parses F:/P:/A[category]: prefixes only in mixed mode', () => {
    expect(previewCandidates(
      'F: run the tests\nP: add a failing test for the empty token\nA[security]: validate the filename',
      4,
      80,
      'mixed',
    )).toEqual([
      { text: 'run the tests', kind: 'followup' },
      { text: 'add a failing test for the empty token', kind: 'proactive', category: 'general' },
      { text: 'validate the filename', kind: 'proactive', category: 'security' },
    ])
    expect(previewCandidates('A[unknown]: check it', 3, 80, 'mixed')[0])
      .toEqual({ text: 'check it', kind: 'proactive', category: 'general' })
    // Without mixed mode the prefix is ordinary text and must not be stripped.
    expect(previewCandidates('F: run the tests', 3, 80)[0]).toEqual({ text: 'F: run the tests', kind: 'followup' })
  })

  it('parses optional [Lnn] leverage scores for proactive candidates only', () => {
    expect(previewCandidates(
      'A[correctness][L95]: fix the primary path\nA[tests][L12]: add an edge test\nA[security][L140]: clamp this score\nF[L99]: run the tests',
      4,
      80,
      'mixed',
    )).toEqual([
      { text: 'fix the primary path', kind: 'proactive', category: 'correctness', leverage: 95 },
      { text: 'add an edge test', kind: 'proactive', category: 'tests', leverage: 12 },
      { text: 'clamp this score', kind: 'proactive', category: 'security', leverage: 100 },
      { text: 'run the tests', kind: 'followup' },
    ])
    expect(finalCandidates('A[security][L88]: validate the filename', 3, 80, 'mixed')).toEqual([
      { text: 'validate the filename', truncated: false, kind: 'proactive', category: 'security', leverage: 88 },
    ])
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

  it('mixed mode keeps long multi-sentence advisor lines with categories while filtering follow-ups', () => {
    const result = finalCandidates(
      'A[security]: Add a failing test for the empty-token branch first, then rerun the suite; otherwise the fix can regress silently.\n'
      + 'P: no suggestion\n'
      + 'F: sounds good\n'
      + 'F: run the tests\n',
      4,
      200,
      'mixed',
    )
    expect(result).toEqual([
      {
        text: 'Add a failing test for the empty-token branch first, then rerun the suite; otherwise the fix can regress silently.',
        truncated: false,
        kind: 'proactive',
        category: 'security',
      },
      { text: 'run the tests', truncated: false, kind: 'followup' },
    ])
  })

  it('mixed mode applies the proactive filter to A/P lines and keeps untyped lines conservative', () => {
    const result = finalCandidates(
      'A[performance]: 为失败分支补一个最小复现测试并补基准。\nP: (silence — no suggestion)\nthis is a very long untyped follow up sentence that should still be filtered out by the word limit',
      4,
      200,
      'mixed',
    )
    expect(result).toEqual([
      { text: '为失败分支补一个最小复现测试并补基准。', truncated: false, kind: 'proactive', category: 'performance' },
    ])
  })

  it('keeps the unscored no-high-value-direction note as a proactive fallback', () => {
    const result = finalCandidates(
      'A[general]: 目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。',
      3,
      200,
      'mixed',
    )
    expect(result).toEqual([{
      text: '目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。',
      truncated: false,
      kind: 'proactive',
      category: 'general',
    }])
    expect(result[0]?.leverage).toBeUndefined()
  })
})

describe('systemPrompt contracts', () => {
  it('keeps the v0.1 follow-up prompt when mode is omitted or explicitly followup', () => {
    const implicit = systemPrompt(40, 'English', 3)
    expect(implicit).toBe(systemPrompt(40, 'English', 3, 'followup'))
    expect(implicit).toContain('up to 3 suggestions, one per line')
    expect(implicit).not.toContain('A[category]')
    expect(systemPrompt(40, '简体中文', 3)).toContain('最多回复 3 条建议，每行一条')
  })

  it('asks for categorized advisor suggestions in mixed mode', () => {
    const en = systemPrompt(120, 'English', 3, 'mixed')
    expect(en).toContain('senior development advisor')
    expect(en).toContain('A[category]')
    expect(en).toContain('security')
    expect(en).toContain('performance')
    expect(en).toContain('stability')
    expect(en).toContain('content')
    expect(en).toContain('Output at most 3 lines total')
    expect(en).toContain('highest-leverage')
    expect(en).toContain('default to exactly one top-pick A')
    expect(en).toContain('Edge-case robustness tests')
    expect(en).toContain('No high-value investment direction is available right now')
    expect(en).not.toContain('Must include at least one A line')
    expect(en).toContain('F (follow-up, optional)')
    const zh = systemPrompt(120, '简体中文', 3, 'mixed')
    expect(zh).toContain('资深开发顾问')
    expect(zh).toContain('A[category]')
    expect(zh).toContain('security')
    expect(zh).toContain('性能')
    expect(zh).toContain('稳定性')
    expect(zh).toContain('总共最多输出 3 行')
    expect(zh).toContain('最高杠杆')
    expect(zh).toContain('默认只输出 1 条首选 A')
    expect(zh).toContain('边缘健壮性补测')
    expect(zh).toContain('目前方向没有高价值投入方向')
    expect(zh).toContain('不要什么都不说')
    expect(zh).not.toContain('必须至少给出一条 A 行')
  })

  it('prefers a complete verifiable outcome over a pure preparation step', () => {
    const en = systemPrompt(120, 'English', 3, 'mixed')
    expect(en).toContain('High leverage is not the same as the smallest preparatory step')
    expect(en).toContain('smallest complete action that produces a verifiable result')
    expect(en).toContain('pure inventory, list, or definition document')
    expect(en).toContain('give the combined verifiable action')
    const zh = systemPrompt(120, '简体中文', 3, 'mixed')
    expect(zh).toContain('最高杠杆不等于最细小的准备步骤')
    expect(zh).toContain('最小完整动作')
    expect(zh).toContain('不要只输出盘点、列清单或定义文档')
    expect(zh).toContain('给出合并后的可验证动作')
  })

  it('withholds a scored highest-leverage pick without Goal or Task Context', () => {
    const en = systemPrompt(120, 'English', 3, 'mixed')
    expect(en).toContain('If there is no [Task Context] and no [Goal], [Plan Mode] or [Todo List] goal information')
    expect(en).toContain('do not attach a [Lnn] leverage score to any A line')
    expect(en).toContain('nearest-neighbour test patch')
    expect(en).toContain('Your entire reply must be exactly this line')
    expect(en).toContain('unscored missing-goal note described above')
    const zh = systemPrompt(120, '简体中文', 3, 'mixed')
    expect(zh).toContain('若上下文里没有 [Task Context]，也没有 [Goal]、[Plan Mode] 或 [Todo List]')
    expect(zh).toContain('不要给任何 A 行 [Lnn] 杠杆分')
    expect(zh).toContain('最近邻的“补边界测试、补命名或小重构”')
    expect(zh).toContain('你的整个回答必须只有下面这一行')
    expect(zh).toContain('缺少 Goal/Task Context 时请求补充目标的')
  })

  it('treats [Feedback Calibration] as a descriptive weak prior only', () => {
    const en = systemPrompt(120, 'English', 3, 'mixed')
    expect(en).toContain('If [Feedback Calibration] is present')
    expect(en).toContain('no exposure denominator')
    expect(en).toContain('weak prior')
    const zh = systemPrompt(120, '简体中文', 3, 'mixed')
    expect(zh).toContain('若提供了 [Feedback Calibration]')
    expect(zh).toContain('没有曝光分母')
    expect(zh).toContain('弱先验参考')
    expect(en).toContain('If [Board Progress] is present')
    expect(en).toContain('consecutive board Task Context snapshots')
    expect(zh).toContain('若提供了 [Board Progress]')
    expect(zh).toContain('相邻真实看板 Task Context snapshot 的差分')
  })
})

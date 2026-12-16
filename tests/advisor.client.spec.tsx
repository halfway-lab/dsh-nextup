// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { AdvisorSuggestions, shouldResetDismissal } from '../src/browser/AdvisorSuggestions.tsx'
import type { AdvisorSuggestionsProps } from '../src/browser/AdvisorSuggestions.tsx'
import { actionZh } from '../src/browser/action-locales.ts'
import { NEXTUP_FEEDBACK_ROUTE_PATH, NEXTUP_ROUTE_PATH, type NextUpFeedbackPayload } from '../src/rpc-contract.ts'
import type { NextUpSuggestion } from '../src/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const SUGGESTION: NextUpSuggestion = {
  turn: 3,
  baseSeq: 20,
  acceptKey: 'Tab',
  suggestions: [
    { text: '跑一下测试', truncated: false, kind: 'followup' },
    { text: '为上传接口增加文件名白名单校验，并补一个拒绝 .html 的测试。', truncated: false, kind: 'proactive', category: 'security', leverage: 92 },
    { text: '为列表接口补分页基准测试，避免 N+1 查询。', truncated: false, kind: 'proactive', category: 'performance', leverage: 35 },
  ],
}

function kit(
  suggestion: NextUpSuggestion | null = SUGGESTION,
  over: { running?: boolean; draft?: string; phase?: string; preview?: unknown; generating?: boolean } = {},
) {
  const state = { running: over.running ?? false, draft: over.draft ?? '', phase: over.phase ?? 'plain' }
  let currentSuggestion = suggestion
  const setDraft = vi.fn((text: string) => { state.draft = text })
  const submit = vi.fn()
  const feedbackCalls: NextUpFeedbackPayload[] = []
  const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) === NEXTUP_FEEDBACK_ROUTE_PATH) {
      feedbackCalls.push(JSON.parse(String(init?.body)) as NextUpFeedbackPayload)
      return Response.json({ status: 'recorded' })
    }
    if (String(url) !== NEXTUP_ROUTE_PATH) throw new Error('unexpected URL')
    return Response.json({
      suggestion: currentSuggestion,
      preview: over.preview ?? null,
      generating: over.generating ?? false,
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  const props = {
    sessionId: 'advisor-session',
    useSession: (selector: (value: typeof state) => unknown) => selector(state),
    useInput: (selector: (value: typeof state) => unknown) => selector(state),
    inputActions: { setDraft, submit },
    t: (key: keyof typeof actionZh) => actionZh[key],
  } as unknown as AdvisorSuggestionsProps
  return {
    props,
    state,
    setDraft,
    submit,
    fetchMock,
    feedbackCalls,
    setSuggestion(next: NextUpSuggestion | null) { currentSuggestion = next },
  }
}

describe('AdvisorSuggestions', () => {
  it('shows categorized proactive suggestions and fills only the editable draft on click', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    expect(view.getByText('开发建议')).toBeTruthy()
    expect(view.getByText('安全')).toBeTruthy()
    expect(view.getByText('性能')).toBeTruthy()
    expect(view.getByText('最值得投入')).toBeTruthy()
    expect(view.container.querySelectorAll('[data-top-pick="true"]')).toHaveLength(1)
    expect(view.container.querySelector('[data-top-pick="true"]')?.textContent).toContain('为上传接口增加文件名白名单校验')
    expect(view.queryByText('跑一下测试')).toBeNull()
    const security = view.getByRole('button', { name: /为上传接口增加文件名白名单校验/ })
    fireEvent.click(security)
    expect(k.setDraft).toHaveBeenCalledExactlyOnceWith(
      '为上传接口增加文件名白名单校验，并补一个拒绝 .html 的测试。',
    )
    expect(k.submit).not.toHaveBeenCalled()
  })

  it('ranks by declared leverage instead of suggestion array order', async () => {
    const lowFirst: NextUpSuggestion = {
      ...SUGGESTION,
      suggestions: [
        { text: '为路由参数补一个边界情况测试。', truncated: false, kind: 'proactive', category: 'tests', leverage: 12 },
        { text: '先修复阻塞主流程的登录失效问题。', truncated: false, kind: 'proactive', category: 'correctness', leverage: 95 },
        { text: '跑一下测试', truncated: false, kind: 'followup' },
      ],
    }
    const k = kit(lowFirst)
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    const topPicks = view.container.querySelectorAll('[data-top-pick="true"]')
    expect(topPicks).toHaveLength(1)
    expect(topPicks[0]?.textContent).toContain('先修复阻塞主流程的登录失效问题')
    expect(topPicks[0]?.textContent).not.toContain('边界情况测试')
    const items = view.container.querySelectorAll('.dsh-nextup-advisor-item')
    expect(items[0]?.textContent).toContain('先修复阻塞主流程的登录失效问题')
    expect(items[1]?.textContent).toContain('边界情况测试')

    const noScores = { ...SUGGESTION, suggestions: SUGGESTION.suggestions.map(({ leverage, ...candidate }) => candidate) }
    const unscored = kit(noScores)
    const noScoreView = render(<AdvisorSuggestions {...unscored.props} />)
    await waitFor(() => { expect(noScoreView.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    expect(noScoreView.container.querySelector('[data-top-pick="true"]')).toBeNull()
    expect(noScoreView.container.querySelector('.dsh-nextup-top')).toBeNull()
    expect(within(noScoreView.container).queryByRole('button', { name: '值得' })).toBeNull()
    expect(within(noScoreView.container).queryByRole('button', { name: '不值得' })).toBeNull()
  })

  it('submits explicit worth-it feedback for the top pick and confirms it', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(view.getByRole('button', { name: '值得' }))
    await waitFor(() => { expect(k.feedbackCalls).toHaveLength(1) })
    expect(k.feedbackCalls[0]).toEqual({
      sessionId: 'advisor-session', turn: 3, baseSeq: 20, candidateIndex: 0, signal: 'worth_it',
    })
    await waitFor(() => { expect(view.getByRole('status').textContent).toBe('已记录反馈') })
    expect(k.setDraft).not.toHaveBeenCalled()
    expect(k.submit).not.toHaveBeenCalled()
  })

  it('submits not-worth-it feedback for the top pick', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(view.getByRole('button', { name: '不值得' }))
    await waitFor(() => { expect(k.feedbackCalls).toHaveLength(1) })
    expect(k.feedbackCalls[0]).toMatchObject({ candidateIndex: 0, signal: 'not_worth_it' })
  })

  it('records accepted candidate clicks and dismissals as implicit feedback', async () => {
    const accepted = kit()
    const acceptedView = render(<AdvisorSuggestions {...accepted.props} />)
    await waitFor(() => { expect(acceptedView.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(acceptedView.getByRole('button', { name: /为上传接口增加文件名白名单校验/ }))
    await waitFor(() => { expect(accepted.feedbackCalls).toHaveLength(1) })
    expect(accepted.feedbackCalls[0]).toEqual({
      sessionId: 'advisor-session', turn: 3, baseSeq: 20, candidateIndex: 0, signal: 'accepted',
    })

    cleanup()
    const dismissed = kit()
    const dismissedView = render(<AdvisorSuggestions {...dismissed.props} />)
    await waitFor(() => { expect(dismissedView.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(dismissedView.getByRole('button', { name: '隐藏建议' }))
    await waitFor(() => { expect(dismissed.feedbackCalls).toHaveLength(1) })
    expect(dismissed.feedbackCalls[0]).toEqual({
      sessionId: 'advisor-session', turn: 3, baseSeq: 20, candidateIndex: null, signal: 'dismissed',
    })
  })

  it('breaks equal top leverage scores by original array order', async () => {
    const tied: NextUpSuggestion = {
      ...SUGGESTION,
      suggestions: [
        { text: '较低杠杆的先出现项。', truncated: false, kind: 'proactive', category: 'tests', leverage: 30 },
        { text: '并列最高分的第一条。', truncated: false, kind: 'proactive', category: 'correctness', leverage: 90 },
        { text: '并列最高分的第二条。', truncated: false, kind: 'proactive', category: 'security', leverage: 90 },
      ],
    }
    const view = render(<AdvisorSuggestions {...kit(tied).props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    const items = [...view.container.querySelectorAll('.dsh-nextup-advisor-item')]
    expect(items.map(item => item.textContent)).toEqual([
      expect.stringContaining('并列最高分的第一条。'),
      expect.stringContaining('并列最高分的第二条。'),
      expect.stringContaining('较低杠杆的先出现项。'),
    ])
    const topPicks = view.container.querySelectorAll('[data-top-pick="true"]')
    expect(topPicks).toHaveLength(1)
    expect(topPicks[0]?.textContent).toContain('并列最高分的第一条。')
  })

  it('lets scored candidates beat earlier unscored candidates in a partial-score list', async () => {
    const partial: NextUpSuggestion = {
      ...SUGGESTION,
      suggestions: [
        { text: '没有杠杆分的先出现项。', truncated: false, kind: 'proactive', category: 'tests' },
        { text: '有 70 分的候选。', truncated: false, kind: 'proactive', category: 'correctness', leverage: 70 },
        { text: '另一个没有分数的项。', truncated: false, kind: 'proactive', category: 'performance' },
        { text: '有 50 分的候选。', truncated: false, kind: 'proactive', category: 'security', leverage: 50 },
      ],
    }
    const view = render(<AdvisorSuggestions {...kit(partial).props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    const items = [...view.container.querySelectorAll('.dsh-nextup-advisor-item')]
    expect(items.map(item => item.textContent)).toEqual([
      expect.stringContaining('有 70 分的候选。'),
      expect.stringContaining('有 50 分的候选。'),
      expect.stringContaining('没有杠杆分的先出现项。'),
      expect.stringContaining('另一个没有分数的项。'),
    ])
    const topPicks = view.container.querySelectorAll('[data-top-pick="true"]')
    expect(topPicks).toHaveLength(1)
    expect(topPicks[0]?.textContent).toContain('有 70 分的候选。')
  })

  it('keeps unscored real candidates ahead of an unscored direction fallback note', async () => {
    const fallbackFirst: NextUpSuggestion = {
      ...SUGGESTION,
      suggestions: [
        {
          text: '目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。',
          truncated: false, kind: 'proactive', category: 'general',
        },
        { text: '真实但无分的候选一。', truncated: false, kind: 'proactive', category: 'correctness' },
        { text: '真实但无分的候选二。', truncated: false, kind: 'proactive', category: 'tests' },
      ],
    }
    const view = render(<AdvisorSuggestions {...kit(fallbackFirst).props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    const items = [...view.container.querySelectorAll('.dsh-nextup-advisor-item')]
    expect(items.map(item => item.textContent)).toEqual([
      expect.stringContaining('真实但无分的候选一。'),
      expect.stringContaining('真实但无分的候选二。'),
    ])
    const notes = [...view.container.querySelectorAll('.dsh-nextup-advisor-note')]
    expect(notes).toHaveLength(1)
    expect(notes[0]?.textContent).toContain('目前方向没有高价值投入方向')
    expect(view.container.querySelector('[data-top-pick="true"]')).toBeNull()
    expect(view.container.querySelector('.dsh-nextup-top')).toBeNull()
  })

  it('renders a lone fallback note without a top-pick badge or selectable candidate', async () => {
    const fallbackOnly: NextUpSuggestion = {
      ...SUGGESTION,
      suggestions: [{
        text: '目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。',
        truncated: false, kind: 'proactive', category: 'general',
      }],
    }
    const view = render(<AdvisorSuggestions {...kit(fallbackOnly).props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    expect(view.container.querySelector('[data-top-pick="true"]')).toBeNull()
    expect(view.container.querySelector('.dsh-nextup-top')).toBeNull()
    expect(view.container.querySelectorAll('.dsh-nextup-advisor-item')).toHaveLength(0)
    const note = view.container.querySelector('.dsh-nextup-advisor-note')
    expect(note?.getAttribute('data-nextup-fallback')).toBe('')
    expect(note?.textContent).toContain('目前方向没有高价值投入方向')
    expect(view.getAllByRole('button')).toHaveLength(1)
  })

  it('hides the strip after dismissal without filling the draft', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(view.getByRole('button', { name: '隐藏建议' }))
    expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()
    expect(k.setDraft).not.toHaveBeenCalled()
    expect(k.submit).not.toHaveBeenCalled()
  })

  it('hides by the dismissed baseSeq and reappears when a newer baseSeq arrives', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(view.getByRole('button', { name: '隐藏建议' }))
    expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()

    // A different suggestion with the SAME baseSeq must stay dismissed.
    const callsBefore = k.fetchMock.mock.calls.length
    k.setSuggestion({
      ...SUGGESTION,
      suggestions: [{
        text: '同一 baseSeq 的新建议仍保持隐藏。',
        truncated: false,
        kind: 'proactive',
        category: 'correctness',
      }],
    })
    await waitFor(() => {
      expect(k.fetchMock.mock.calls.length).toBeGreaterThan(callsBefore)
    }, { timeout: 2500 })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()

    // A newer suggestion (different baseSeq) restores the strip automatically.
    k.setSuggestion({
      ...SUGGESTION,
      turn: 4,
      baseSeq: 21,
      suggestions: [{
        text: '为搜索接口补输入长度限制测试。',
        truncated: false,
        kind: 'proactive',
        category: 'security',
      }],
    })
    await waitFor(() => {
      expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull()
    }, { timeout: 2500 })
    expect(view.getByText('为搜索接口补输入长度限制测试。')).toBeTruthy()

    // Rolling back to the previously dismissed baseSeq must not resurrect the old dismissal.
    const callsBeforeRollback = k.fetchMock.mock.calls.length
    k.setSuggestion(SUGGESTION)
    await waitFor(() => {
      expect(k.fetchMock.mock.calls.length).toBeGreaterThan(callsBeforeRollback)
    }, { timeout: 2500 })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull()
  })

  it('forgets dismissal when the suggestion becomes null so an old baseSeq is shown again', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(view.getByRole('button', { name: '隐藏建议' }))
    expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()

    const beforeClear = k.fetchMock.mock.calls.length
    k.setSuggestion(null)
    await waitFor(() => {
      expect(k.fetchMock.mock.calls.length).toBeGreaterThan(beforeClear)
    }, { timeout: 2500 })
    await new Promise(resolve => setTimeout(resolve, 50))

    k.setSuggestion(SUGGESTION)
    await waitFor(() => {
      expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull()
    }, { timeout: 2500 })
    expect(view.getByRole('button', { name: '隐藏建议' })).toBeTruthy()
  })

  it('does not carry dismissal across session changes', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(view.getByRole('button', { name: '隐藏建议' }))
    expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()

    view.rerender(<AdvisorSuggestions {...k.props} sessionId="advisor-session-2" />)
    await waitFor(() => {
      expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull()
    }, { timeout: 2500 })
    expect(view.getByRole('button', { name: '隐藏建议' })).toBeTruthy()
  })

  it('renders no dismiss button when the suggestion is follow-up-only', async () => {
    const k = kit({
      ...SUGGESTION,
      suggestions: [{ text: '跑一下测试', truncated: false, kind: 'followup' }],
    })
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(k.fetchMock).toHaveBeenCalled() })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()
    expect(view.queryByRole('button', { name: '隐藏建议' })).toBeNull()
  })

  it('keeps the same baseSeq hidden across two consecutive polls', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    fireEvent.click(view.getByRole('button', { name: '隐藏建议' }))
    expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()

    for (let poll = 0; poll < 2; poll += 1) {
      const previousCalls = k.fetchMock.mock.calls.length
      k.setSuggestion({
        ...SUGGESTION,
        baseSeq: 20,
        suggestions: [{
          text: '同一 baseSeq 的轮询建议 ' + String(poll),
          truncated: false,
          kind: 'proactive',
          category: 'tests',
        }],
      })
      await waitFor(() => {
        expect(k.fetchMock.mock.calls.length).toBeGreaterThan(previousCalls)
      }, { timeout: 2500 })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()
    }
  })

  it('shouldResetDismissal keys clearing on session, null and baseSeq', () => {
    const previous = { sessionId: 'advisor-session', baseSeq: 20 }
    expect(shouldResetDismissal(previous, 'advisor-session', true, 20)).toBe(false)
    expect(shouldResetDismissal(previous, 'advisor-session', true, 21)).toBe(true)
    expect(shouldResetDismissal(previous, 'advisor-session', true, 19)).toBe(true)
    expect(shouldResetDismissal(previous, 'advisor-session', false, 20)).toBe(true)
    expect(shouldResetDismissal(previous, 'advisor-session', true, undefined)).toBe(true)
    expect(shouldResetDismissal(previous, 'advisor-session', true, '20' as unknown as number)).toBe(true)
    expect(shouldResetDismissal(previous, 'other-session', true, 20)).toBe(true)
    expect(shouldResetDismissal(null, 'advisor-session', false, undefined)).toBe(false)
  })

  it('clears a dismissal queued for the old baseSeq when baseSeq changes in the same frame', async () => {
    vi.useFakeTimers()
    try {
      const k = kit()
      const view = render(<AdvisorSuggestions {...k.props} />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull()

      k.setSuggestion({
        ...SUGGESTION,
        turn: 4,
        baseSeq: 21,
        suggestions: [{
          text: '同帧切换后的新建议。',
          truncated: false,
          kind: 'proactive',
          category: 'tests',
        }],
      })
      await act(async () => {
        fireEvent.click(view.getByRole('button', { name: '隐藏建议' }))
        await vi.advanceTimersByTimeAsync(700)
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull()
      expect(view.getByText('同帧切换后的新建议。')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('hides for follow-up-only suggestions, non-empty drafts, running agents, and streaming previews', async () => {
    const noAdvisors: NextUpSuggestion = {
      ...SUGGESTION,
      suggestions: [{ text: '跑一下测试', truncated: false, kind: 'followup' }],
    }
    for (const k of [
      kit(noAdvisors),
      kit(SUGGESTION, { draft: '已输入内容' }),
      kit(SUGGESTION, { running: true }),
      kit(SUGGESTION, { generating: true }),
      kit(SUGGESTION, { preview: { turn: 3, baseSeq: 20, acceptKey: 'Tab', suggestions: [{ text: '流式', kind: 'proactive', category: 'security' }] } }),
    ]) {
      const view = render(<AdvisorSuggestions {...k.props} />)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(view.container.querySelector('[data-nextup-advisor]')).toBeNull()
      view.unmount()
    }
  })
})

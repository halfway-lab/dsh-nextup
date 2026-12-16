// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { AdvisorSuggestions } from '../src/browser/AdvisorSuggestions.tsx'
import type { AdvisorSuggestionsProps } from '../src/browser/AdvisorSuggestions.tsx'
import { actionZh } from '../src/browser/action-locales.ts'
import { NEXTUP_ROUTE_PATH } from '../src/rpc-contract.ts'
import type { NextUpSuggestion } from '../src/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const SUGGESTION: NextUpSuggestion = {
  turn: 3,
  baseSeq: 20,
  acceptKey: 'Tab',
  suggestions: [
    { text: '跑一下测试', truncated: false, kind: 'followup' },
    { text: '为上传接口增加文件名白名单校验，并补一个拒绝 .html 的测试。', truncated: false, kind: 'proactive', category: 'security' },
    { text: '为列表接口补分页基准测试，避免 N+1 查询。', truncated: false, kind: 'proactive', category: 'performance' },
  ],
}

function kit(
  suggestion: NextUpSuggestion | null = SUGGESTION,
  over: { running?: boolean; draft?: string; phase?: string; preview?: unknown; generating?: boolean } = {},
) {
  const state = { running: over.running ?? false, draft: over.draft ?? '', phase: over.phase ?? 'plain' }
  const setDraft = vi.fn((text: string) => { state.draft = text })
  const submit = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    if (String(url) !== NEXTUP_ROUTE_PATH) throw new Error('unexpected URL')
    return Response.json({
      suggestion,
      preview: over.preview ?? null,
      generating: over.generating ?? false,
    })
  }))
  const props = {
    sessionId: 'advisor-session',
    useSession: (selector: (value: typeof state) => unknown) => selector(state),
    useInput: (selector: (value: typeof state) => unknown) => selector(state),
    inputActions: { setDraft, submit },
    t: (key: keyof typeof actionZh) => actionZh[key],
  } as unknown as AdvisorSuggestionsProps
  return { props, state, setDraft, submit }
}

describe('AdvisorSuggestions', () => {
  it('shows categorized proactive suggestions and fills only the editable draft on click', async () => {
    const k = kit()
    const view = render(<AdvisorSuggestions {...k.props} />)
    await waitFor(() => { expect(view.container.querySelector('[data-nextup-advisor]')).not.toBeNull() })
    expect(view.getByText('开发建议')).toBeTruthy()
    expect(view.getByText('安全')).toBeTruthy()
    expect(view.getByText('性能')).toBeTruthy()
    expect(view.queryByText('跑一下测试')).toBeNull()
    const security = view.getByRole('button', { name: /为上传接口增加文件名白名单校验/ })
    fireEvent.click(security)
    expect(k.setDraft).toHaveBeenCalledExactlyOnceWith(
      '为上传接口增加文件名白名单校验，并补一个拒绝 .html 的测试。',
    )
    expect(k.submit).not.toHaveBeenCalled()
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

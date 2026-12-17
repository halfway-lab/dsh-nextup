/**
 * Development-suggestion strip above the composer (conversation.input.dock).
 * Shows the proactive / advisory candidates from the latest final suggestion
 * with their review dimension; clicking one fills the editable draft and never
 * sends. Hidden for follow-up-only results or while the agent is busy.
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { useEffect, useState } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from './action-locales.ts'
import type { SuggestionActionKey } from './action-locales.ts'
import type { NextUpAdvisoryCategory } from '../types.ts'
import type { NextUpFeedbackSignal } from '../rpc-contract.ts'
import { isDirectionFallbackNote, rankCandidates } from './candidate-ranking.ts'
import { candidateSelectionKey, useCandidateSelection } from './candidate-selection.ts'
import { sendNextUpFeedback } from './feedback.ts'
import { useSuggestionSource } from './suggestion-source.ts'

export type AdvisorSuggestionsProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<'nextup.actions'>

/** The suggestion a dismissal was recorded for. */
export interface DismissedSuggestion {
  readonly sessionId: string
  readonly baseSeq: number
}

/** Local confirmation state for the explicit top-pick worth-it question. */
interface FeedbackChoice {
  readonly sessionId: string
  readonly baseSeq: number
  readonly signal: 'worth_it' | 'not_worth_it'
  readonly status: 'pending' | 'recorded' | 'error'
}

/**
 * Whether a recorded dismissal must be cleared after the suggestion identity
 * changed. Pure so callers/tests can pin session, null and baseSeq transitions.
 */
export function shouldResetDismissal(
  previous: DismissedSuggestion | null,
  sessionId: string,
  hasSuggestion: boolean,
  suggestionBaseSeq: number | undefined,
): boolean {
  if (previous === null) return false
  return !hasSuggestion || previous.sessionId !== sessionId
    || typeof suggestionBaseSeq !== 'number' || previous.baseSeq !== suggestionBaseSeq
}

const CATEGORY_KEYS: Record<NextUpAdvisoryCategory, SuggestionActionKey> = {
  correctness: 'categoryCorrectness',
  tests: 'categoryTests',
  performance: 'categoryPerformance',
  security: 'categorySecurity',
  stability: 'categoryStability',
  content: 'categoryContent',
  ux: 'categoryUx',
  maintainability: 'categoryMaintainability',
  general: 'categoryGeneral',
}

const CSS = `
.dsh-nextup-advisor {
  margin: 0 auto 8px; max-width: 100%;
  padding: 8px 10px; border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3);
}
.dsh-nextup-advisor-title {
  margin: 0; font-size: 12px; line-height: 1.4; font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh-nextup-advisor-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  margin: 0 0 6px;
}
.dsh-nextup-advisor-dismiss {
  flex: none; padding: 2px 6px; border: 0; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; line-height: 1.4;
  cursor: pointer;
}
.dsh-nextup-advisor-dismiss:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-nextup-advisor-dismiss:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px;
}
.dsh-nextup-advisor-list { display: flex; flex-direction: column; gap: 4px; }
.dsh-nextup-advisor-feedback {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--dsw-alias-border-l2);
  font-size: 11px; color: var(--dsw-alias-label-secondary);
}
.dsh-nextup-feedback-btn {
  padding: 2px 6px; border: 0; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px;
  line-height: 1.4; cursor: pointer;
}
.dsh-nextup-feedback-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-nextup-feedback-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px;
}
.dsh-nextup-advisor-item {
  display: flex; align-items: flex-start; gap: 8px; width: 100%;
  padding: 6px 8px; border: 0; border-radius: 8px; background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.45;
  text-align: left; cursor: pointer;
}
.dsh-nextup-advisor-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-nextup-advisor-item:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px;
}
.dsh-nextup-cat {
  flex: none; display: inline-flex; align-items: center; height: 20px; padding: 0 7px;
  border-radius: 999px; font-size: 11px; line-height: 1; white-space: nowrap;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform);
}
.dsh-nextup-top {
  flex: none; display: inline-flex; align-items: center; height: 20px; padding: 0 7px;
  border-radius: 999px; font-size: 11px; line-height: 1; white-space: nowrap;
  color: var(--dsw-alias-state-business-primary); border: 1px solid currentColor;
}
.dsh-nextup-advisor-note {
  padding: 6px 8px; color: var(--dsw-alias-label-secondary);
  font-size: 12px; line-height: 1.45;
}
.dsh-nextup-advisor-text { min-width: 0; overflow-wrap: anywhere; }
`

/** Fill only on an explicit click; never sends or executes anything. */
export function AdvisorSuggestions({ sessionId, useSession, useInput, inputActions, t }: AdvisorSuggestionsProps) {
  const running = useSession(state => state.running)
  const draft = useInput(state => state.draft)
  const phase = useInput(state => state.phase)
  const [dismissed, setDismissed] = useState<DismissedSuggestion | null>(null)
  const [feedback, setFeedback] = useState<FeedbackChoice | null>(null)
  const { suggestion, preview, generating } = useSuggestionSource(sessionId)
  const suggestionBaseSeq = suggestion?.baseSeq
  const hasSuggestion = suggestion !== null
  useEffect(() => {
    setDismissed(previous => (
      shouldResetDismissal(previous, sessionId, hasSuggestion, suggestionBaseSeq) ? null : previous
    ))
    setFeedback(null)
  }, [sessionId, hasSuggestion, suggestionBaseSeq])
  const candidates = suggestion === null ? [] : suggestion.suggestions
  const rankedCandidates = rankCandidates(candidates)
  const fallbackNotes = rankedCandidates.filter(isDirectionFallbackNote)
  const selectable = rankedCandidates.filter(candidate => !isDirectionFallbackNote(candidate))
  const selectionKey = candidateSelectionKey(sessionId, suggestion?.turn)
  const { select } = useCandidateSelection(selectionKey, selectable.length)
  const previewing = preview !== null && preview.suggestions.length > 0
  const editable = !running && draft.trim() === '' && (phase === undefined || phase === 'plain')
    && !generating && !previewing
  const advisors = selectable
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => candidate.kind === 'proactive')
  if (!editable || suggestion === null || (advisors.length === 0 && fallbackNotes.length === 0)) return null
  if (dismissed !== null && dismissed.sessionId === sessionId && dismissed.baseSeq === suggestion.baseSeq) {
    return null
  }
  const topPickIndex = typeof advisors[0]?.candidate.leverage === 'number'
    ? advisors[0].index
    : undefined
  const recordFeedback = (signal: NextUpFeedbackSignal, candidateIndex: number | null): Promise<boolean> =>
    sendNextUpFeedback({
      sessionId, turn: suggestion.turn, baseSeq: suggestion.baseSeq, candidateIndex, signal,
    })
  const submitWorthIt = (signal: 'worth_it' | 'not_worth_it'): void => {
    if (topPickIndex === undefined) return
    setFeedback({ sessionId, baseSeq: suggestion.baseSeq, signal, status: 'pending' })
    void recordFeedback(signal, topPickIndex).then(ok => {
      setFeedback(previous => previous !== null && previous.sessionId === sessionId
        && previous.baseSeq === suggestion.baseSeq && previous.signal === signal
        ? { ...previous, status: ok ? 'recorded' : 'error' } : previous)
    })
  }
  const visibleFeedback = feedback !== null && feedback.sessionId === sessionId
    && feedback.baseSeq === suggestion.baseSeq ? feedback : null
  return (
    <div className="dsh-nextup-advisor" data-nextup-advisor="">
      <style>{CSS}</style>
      <div className="dsh-nextup-advisor-head">
        <div className="dsh-nextup-advisor-title">{t('advisorTitle')}</div>
        <button
          type="button"
          className="dsh-nextup-advisor-dismiss"
          title={t('advisorDismiss')}
          aria-label={t('advisorDismiss')}
          onClick={() => {
            void recordFeedback('dismissed', null)
            setDismissed({ sessionId, baseSeq: suggestion.baseSeq })
          }}
        >
          {t('advisorDismiss')}
        </button>
      </div>
      <div className="dsh-nextup-advisor-list">
        {advisors.map(({ candidate, index }) => {
          const category = candidate.category ?? 'general'
          return (
            <button
              key={`${String(index)}:${candidate.text}`}
              type="button"
              className="dsh-nextup-advisor-item"
                title={candidate.text}
                data-category={category}
                data-top-pick={index === topPickIndex ? 'true' : undefined}
              onMouseDown={event => { event.preventDefault() }}
              onClick={() => {
                select(index)
                inputActions.setDraft(candidate.text)
                void recordFeedback('accepted', index)
              }}
              >
                {index === topPickIndex ? <span className="dsh-nextup-top">{t('advisorTopPick')}</span> : null}
                <span className="dsh-nextup-cat">{t(CATEGORY_KEYS[category])}</span>
              <span className="dsh-nextup-advisor-text">{candidate.text}</span>
            </button>
          )
        })}
        {fallbackNotes.map((candidate, index) => (
          <div
            key={`fallback:${String(index)}:${candidate.text}`}
            className="dsh-nextup-advisor-note"
            role="note"
            data-nextup-fallback=""
          >
            <span className="dsh-nextup-advisor-text">{candidate.text}</span>
          </div>
        ))}
      </div>
      {topPickIndex !== undefined && visibleFeedback === null
        ? <div className="dsh-nextup-advisor-feedback">
          <span>{t('advisorFeedbackPrompt')}</span>
          <button type="button" className="dsh-nextup-feedback-btn"
            onClick={() => { submitWorthIt('worth_it') }}>{t('advisorFeedbackWorth')}</button>
          <button type="button" className="dsh-nextup-feedback-btn"
            onClick={() => { submitWorthIt('not_worth_it') }}>{t('advisorFeedbackNotWorth')}</button>
        </div>
        : null}
      {visibleFeedback !== null
        ? <div className="dsh-nextup-advisor-feedback" role="status">
          {visibleFeedback.status === 'pending' ? t('advisorFeedbackPending')
            : visibleFeedback.status === 'recorded' ? t('advisorFeedbackRecorded')
              : t('advisorFeedbackFailed')}
        </div>
        : null}
    </div>
  )
}

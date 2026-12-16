/**
 * Suggested-next-prompt ghost text: reads the host's STORED suggestion over the
 * plugin's own `connection.rpc` channel and, when the session is idle with an
 * empty draft, renders it as light placeholder text INSIDE the composer
 * (overlay slot, `pointer-events: none`, so it never blocks input). Pressing the
 * configured shortcut (default `Tab`) while focus sits in the composer fills the
 * draft with the suggestion through `inputActions.setDraft`, leaving it
 * editable.
 *
 * The suggestion deliberately does NOT arrive through a session projection: a
 * projection advances only on a committed session event, and a plugin-private
 * event type is what made sessions unreadable on cold read (issue #4). See
 * ./suggestion-source.ts for the storage + RPC path that replaced it.
 *
 * `dsh >= 0.2.0` note: the composer is a Lexical `contenteditable` host, not a
 * `<textarea>`, and its native placeholder is a sibling `<div>` rather than a
 * `::placeholder` pseudo-element. Both facts drive the selectors and the focus
 * check below.
 */
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties,
} from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NextUpCandidateKind } from '../types.ts'
import { parseAcceptKey } from './accept-key.ts'
import type { AcceptKeyMatcher } from './accept-key.ts'
import { isDirectionFallbackNote, rankCandidates } from './candidate-ranking.ts'
import { candidateSelectionKey, useCandidateSelection } from './candidate-selection.ts'
import { sendNextUpFeedback } from './feedback.ts'
import { findComposerCard, measureGhostBox, sameGhostBox } from './ghost-geometry.ts'
import type { GhostBox } from './ghost-geometry.ts'
import { useSuggestionSource } from './suggestion-source.ts'

/** Full props of the overlay ghost: session standard kit (session scope). */
export type GhostSuggestionProps = PropsRuntime<'conversation.input.overlay'>

/** Fallback shortcut when the suggestion carries no key or the configured one is unparseable. */
const DEFAULT_ACCEPT_KEY = 'Tab'
const DEFAULT_ACCEPT_MATCHER: AcceptKeyMatcher = event => event.code === 'Tab'
  && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey

const STYLE_TAG_ID = 'dsh-nextup-style'
let styleUsers = 0

const CSS_TEXT = `
.dsh-nextup-ghost {
  position: absolute;
  /* FALLBACK ONLY. The component measures the draft editor's text origin at
     runtime (ghost-geometry.ts) and overrides top/left/right with inline px.
     These numbers only apply where nothing can be measured (jsdom, a detached
     tree) and mirror the current composer: card padding-top 8px + editor
     padding-top 4px, editor padding-left 14px / padding-right 8px.

     A fixed offset alone cannot work: the card is a flex column whose children
     above the editor (accessory slot, the attachments row that carries pasted
     image chips) change height, so a stylesheet offset lands on those chips as
     soon as the composer has an attachment. */
  top: 12px;
  left: 14px;
  right: 8px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: hidden;
  font: inherit;
  font-size: inherit;
  line-height: inherit;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: none;
  user-select: none;
}
/* The native composer placeholder ("给智能体发消息") occupies the SAME text
   origin as the ghost. In dsh >= 0.2.0 it is a real element, not a textarea
   ::placeholder pseudo-element, so hiding it means hiding that node: while a
   ghost is visible the two would otherwise paint on top of each other and
   neither reads. Scoped with :has() to the composer that actually carries a
   ghost, so the built-in placeholder is untouched everywhere else.

   Visibility (not display) is deliberate: the node still occupies its box, so
   the composer's height and the ghost's baseline do not shift when the
   suggestion appears or is accepted. */
[data-composer-card]:has(.dsh-nextup-ghost) [data-composer-placeholder] {
  visibility: hidden;
}
/* Older assemblies (and any future regression back to a textarea) paint the
   placeholder with the pseudo-element; WebKit uses -webkit-text-fill-color,
   which outranks color, so both must go transparent. */
[data-composer-card]:has(.dsh-nextup-ghost) textarea::placeholder {
  color: transparent;
  -webkit-text-fill-color: transparent;
}
`

const ROOT_STYLE: CSSProperties = { display: 'contents' }

/**
 * Whether focus currently sits in the chat composer's editor.
 *
 * The composer changed shape in `dsh >= 0.2.0` (Lexical `contenteditable` host
 * instead of a `<textarea>`), so this matches either form rather than
 * asserting one. The editor layer's `[data-input-scroll]` marker is the stable
 * anchor: it identifies the composer regardless of the inner element, and a
 * node inside it therefore means "the user is typing a prompt".
 * @returns true when the active element belongs to the composer editor.
 */
function isComposerFocused(card: Element | null): boolean {
  const active = document.activeElement
  if (active === null || card === null) return false
  if (!card.contains(active)) return false
  if (active instanceof HTMLTextAreaElement) return true
  if (!(active instanceof HTMLElement)) return false
  // The editable host itself, or anything inside it (a chip portal, a decorator).
  return active.isContentEditable || active.closest('[data-input-scroll]') !== null
}

/**
 * Render the suggestion as placeholder text inside the composer; accept on the
 * configured shortcut (default Tab).
 *
 * @param props - standard session kit (session snapshot, input state, actions).
 */
export function GhostSuggestion({
  useSession, useInput, inputActions, sessionId,
}: GhostSuggestionProps) {
  const { suggestion, preview, generating } = useSuggestionSource(sessionId)
  const running = useSession(s => s.running)
  const draft = useInput(s => s.draft)
  const phase = useInput(s => s.phase)

  // A streaming preview temporarily replaces the stored suggestion: the host
  // retires the old record at turn end and fills the preview as candidate
  // lines arrive. Once the final record lands the preview clears and the
  // stored candidate list takes over.
  const streaming = preview !== null && preview.suggestions.length > 0
  const candidates: readonly {
    readonly text: string
    readonly kind: NextUpCandidateKind
    readonly leverage?: number | undefined
  }[] = rankCandidates(streaming
    ? preview.suggestions.map(candidate => ({
      text: candidate.text,
      kind: candidate.kind,
      leverage: candidate.leverage,
    }))
    : suggestion === null ? [] : suggestion.suggestions.map(candidate => ({
      text: candidate.text,
      kind: candidate.kind ?? 'followup',
      leverage: candidate.leverage,
    }))).filter(candidate => !isDirectionFallbackNote(candidate))
  const turn = streaming ? preview.turn : suggestion?.turn
  const acceptKey = (streaming ? preview.acceptKey : suggestion?.acceptKey) ?? DEFAULT_ACCEPT_KEY
  const { index, select } = useCandidateSelection(candidateSelectionKey(sessionId, turn), candidates.length)

  const visible = !running
    && (phase === undefined || phase === 'plain')
    && draft.trim() === ''
    && candidates.length > 0
  const display = visible ? candidates[index]?.text : undefined
  const displayKind = visible ? candidates[index]?.kind : undefined
  // Accepting is only allowed once the final record exists: a streaming
  // preview may still be a partial sentence, so Tab waits for completion.
  const acceptText = visible && !streaming && !generating && suggestion !== null
    ? candidates[index]?.text
    : undefined
  const ghostRef = useRef<HTMLDivElement | null>(null)

  // A malformed configured shortcut degrades to the default Tab matcher
  // instead of disabling accept entirely.
  const acceptMatcher = useMemo(
    () => parseAcceptKey(acceptKey) ?? DEFAULT_ACCEPT_MATCHER,
    [acceptKey],
  )

  // Accept the suggestion into the draft (editable) on the configured
  // shortcut while the composer editor holds focus. Intercepting Tab here is
  // what stops the browser from moving focus instead of adopting the text.
  //
  // Focus detection must accept BOTH composer shapes: `dsh >= 0.2.0` replaced
  // the `<textarea>` with a Lexical `contenteditable` host, so an
  // `instanceof HTMLTextAreaElement` test never matches on a current build and
  // Tab silently did nothing.
  useEffect(() => {
    if (display === undefined) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return
      const card = ghostRef.current?.closest('[data-composer-card]') ?? null
      if (!isComposerFocused(card)) return
      if (candidates.length > 1 && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
        && (event.code === 'ArrowDown' || event.code === 'ArrowUp')) {
        event.preventDefault()
        select(index + (event.code === 'ArrowDown' ? 1 : -1))
        return
      }
      if (acceptText === undefined || !acceptMatcher(event)) return
      event.preventDefault()
      inputActions.setDraft(acceptText)
      if (suggestion !== null) {
        void sendNextUpFeedback({
          sessionId, turn: suggestion.turn, baseSeq: suggestion.baseSeq,
          candidateIndex: index, signal: 'accepted',
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [display, acceptText, candidates.length, index, select, acceptMatcher, inputActions, suggestion, sessionId])

  // Inject the ghost styles once for as long as this plugin is mounted.
  useEffect(() => {
    styleUsers += 1
    if (document.getElementById(STYLE_TAG_ID) === null) {
      const tag = document.createElement('style')
      tag.id = STYLE_TAG_ID
      tag.textContent = CSS_TEXT
      document.head.appendChild(tag)
    }
    return () => {
      styleUsers -= 1
      if (styleUsers !== 0) return
      document.getElementById(STYLE_TAG_ID)?.remove()
    }
  }, [])

  // Align the ghost with the draft's text origin instead of trusting a
  // stylesheet offset: the overlay anchor sits at the CARD's top edge, while the
  // editor can be pushed down by the accessory slot and by the attachments row
  // (pasted image chips). Measuring keeps the ghost on the first text line no
  // matter what the composer stacks above it, and re-measuring on resize covers
  // an attachment appearing, a font-size preference change, or the composer
  // switching between hero and docked layouts.
  const [ghostBox, setGhostBox] = useState<GhostBox | undefined>(undefined)

  useLayoutEffect(() => {
    const node = ghostRef.current
    const card = node === null ? null : findComposerCard(node)
    if (node === null || card === null) {
      setGhostBox(previous => (previous === undefined ? previous : undefined))
      return
    }
    // rAF-debounced so a ResizeObserver callback cannot re-enter layout in the
    // same frame (which browsers report as an observer loop).
    let frame: number | undefined
    const sync = (): void => {
      const next = measureGhostBox(card)
      setGhostBox(previous => (sameGhostBox(previous, next) ? previous : next))
    }
    const schedule = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        sync()
        return
      }
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        sync()
      })
    }
    sync()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined
    if (observer !== undefined) {
      observer.observe(card)
      const scroll = card.querySelector('[data-input-scroll]')
      if (scroll !== null) observer.observe(scroll)
    }
    window.addEventListener('resize', schedule)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [display])

  if (display === undefined) return null
  const ghostStyle: CSSProperties | undefined = ghostBox === undefined
    ? undefined
    : {
      top: `${ghostBox.top}px`,
      left: `${ghostBox.left}px`,
      right: 'auto',
      width: `${ghostBox.width}px`,
    }
  return (
    <div style={ROOT_STYLE} data-nextup-ghost="" data-nextup-streaming={streaming ? '' : undefined} data-nextup-kind={displayKind}>
      <div ref={ghostRef} className="dsh-nextup-ghost" style={ghostStyle} aria-hidden>
        {display}
      </div>
    </div>
  )
}

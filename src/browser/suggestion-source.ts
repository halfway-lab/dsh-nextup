/**
 * Browser-side suggestion source: reads the host's stored suggestion and
 * in-flight streaming preview from the plugin's own route on the shared
 * `/api` gateway.
 *
 * The suggestion does NOT travel through a session projection: delivery is a
 * plugin-owned fetch route, so nothing is written to the session log. A plain
 * `fetch` keeps this module free of any `dsh-client-*` import, which matters
 * because the client bundle's module whitelist (`PLATFORM_MODULES`) does not
 * seed them.
 *
 * Refresh is a bounded recursive poll: 700 ms while idle, 300 ms while a
 * preview is streaming. Polling stops as soon as the component unmounts.
 * @module dsh-nextup/browser/suggestion-source
 */

import { useCallback, useEffect, useState } from 'react'
import type { NextUpAdvisoryCategory, NextUpCandidate, NextUpPreview, NextUpSuggestion } from '../types.ts'
import { NEXTUP_GENERATE_ROUTE_PATH, NEXTUP_ROUTE_METHOD, NEXTUP_ROUTE_PATH } from '../rpc-contract.ts'

/** Poll interval for the stored suggestion while no generation is streaming. */
export const POLL_INTERVAL_MS = 700

/** Faster poll interval while the host reports a streaming preview. */
export const PREVIEW_POLL_INTERVAL_MS = 300

/** One read result: the durable suggestion and any in-flight preview. */
export interface NextUpSuggestionState {
  readonly suggestion: NextUpSuggestion | null
  readonly preview: NextUpPreview | null
  /** True while the host has a generation in flight for this session. */
  readonly generating: boolean
}

/**
 * Read the stored suggestion and streaming preview for one session.
 *
 * Every failure mode returns `null` rather than throwing: this feeds ghost
 * text inside the composer, and a broken read must degrade to "no suggestion"
 * instead of surfacing an error where the user is typing.
 * @param sessionId - session whose suggestion is read.
 * @param signal - abort signal for the request.
 * @returns the suggestion state, or `null` when the read failed.
 */
export async function fetchSuggestionState(
  sessionId: string,
  signal: AbortSignal,
): Promise<NextUpSuggestionState | null> {
  try {
    const response = await fetch(NEXTUP_ROUTE_PATH, {
      method: NEXTUP_ROUTE_METHOD,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
      signal,
    })
    if (!response.ok) {
      warnOnce(`nextup: read failed with HTTP ${String(response.status)}`)
      return null
    }
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return null
    const record = body as Record<string, unknown>
    const suggestion = isSuggestion(record.suggestion) ? record.suggestion : null
    const preview = isPreview(record.preview) ? record.preview : null
    const generating = record.generating === true
    return { suggestion, preview, generating }
  } catch (error) {
    // An aborted request is the normal unmount path; a genuine transport
    // failure shows nothing rather than a broken composer. It is still
    // reported once: a silent catch here is indistinguishable from "no
    // suggestion yet", which makes a misconfigured channel undebuggable.
    warnOnce(`nextup: read threw ${String(error)}`)
    return null
  }
}

const CATEGORIES: ReadonlySet<NextUpAdvisoryCategory> = new Set([
  'correctness', 'tests', 'performance', 'security', 'stability', 'content', 'ux', 'maintainability', 'general',
])

/** Validate one candidate before it can become editor text. */
function isCandidate(value: unknown): value is NextUpCandidate {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.text === 'string' && record.text.trim() !== ''
    && typeof record.truncated === 'boolean'
    && (record.kind === undefined || record.kind === 'followup' || record.kind === 'proactive')
    && (record.category === undefined || CATEGORIES.has(record.category as NextUpAdvisoryCategory))
    && (record.leverage === undefined || (
      typeof record.leverage === 'number' && Number.isInteger(record.leverage)
      && record.leverage >= 0 && record.leverage <= 100
    ))
}

/** Validate one stored suggestion payload before it can become editor text. */
function isSuggestion(value: unknown): value is NextUpSuggestion {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return Array.isArray(record.suggestions)
    && record.suggestions.length > 0
    && record.suggestions.every(isCandidate)
    && Number.isSafeInteger(record.turn) && Number(record.turn) >= 0
    && Number.isSafeInteger(record.baseSeq) && Number(record.baseSeq) >= 0
    && (record.acceptKey === undefined || typeof record.acceptKey === 'string')
}

/** Validate one in-flight preview before it can become editor text. */
function isPreview(value: unknown): value is NextUpPreview {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return Array.isArray(record.suggestions)
    && record.suggestions.length > 0
    && record.suggestions.every((item) => {
      if (typeof item !== 'object' || item === null) return false
      const candidate = item as Record<string, unknown>
      return typeof candidate.text === 'string' && candidate.text.trim() !== ''
        && (candidate.kind === 'followup' || candidate.kind === 'proactive')
        && (candidate.category === undefined || CATEGORIES.has(candidate.category as NextUpAdvisoryCategory))
        && (candidate.leverage === undefined || (
          typeof candidate.leverage === 'number' && Number.isInteger(candidate.leverage)
          && candidate.leverage >= 0 && candidate.leverage <= 100
        ))
    })
    && Number.isSafeInteger(record.turn) && Number(record.turn) >= 0
    && Number.isSafeInteger(record.baseSeq) && Number(record.baseSeq) >= 0
    && (record.acceptKey === undefined || typeof record.acceptKey === 'string')
}

export type ManualSuggestionResult =
  | { readonly status: 'generated'; readonly suggestion: NextUpSuggestion }
  | { readonly status: 'empty' | 'busy' | 'no-context' | 'error'; readonly suggestion: null }

/** One explicit, bounded host request. It never writes the composer draft. */
export async function requestSuggestion(sessionId: string, signal: AbortSignal): Promise<ManualSuggestionResult> {
  try {
    const response = await fetch(NEXTUP_GENERATE_ROUTE_PATH, {
      method: NEXTUP_ROUTE_METHOD,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
      signal,
    })
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || !('status' in body)) {
      return { status: 'error', suggestion: null }
    }
    if (response.status === 409 && body.status === 'busy') return { status: 'busy', suggestion: null }
    if (!response.ok) return { status: 'error', suggestion: null }
    if (body.status === 'generated' && 'suggestion' in body && isSuggestion(body.suggestion)) {
      return { status: 'generated', suggestion: body.suggestion }
    }
    if (body.status === 'empty' || body.status === 'no-context') return { status: body.status, suggestion: null }
    return { status: 'error', suggestion: null }
  } catch {
    return { status: 'error', suggestion: null }
  }
}

/** Whether the one-shot transport diagnostic has already been emitted. */
let warned = false

/**
 * Report a transport failure once per page. Rate-limited because the caller
 * polls: an unreachable host would otherwise write this line every interval.
 * @param message - the diagnostic to emit.
 */
function warnOnce(message: string): void {
  if (warned) return
  warned = true
  console.warn(message)
}

/**
 * Subscribe to the stored suggestion and streaming preview for one session,
 * polling while mounted. The first read is immediate so a suggestion stored
 * before this page loaded reappears without waiting a full interval.
 * @param sessionId - session whose suggestion is tracked.
 * @returns the latest suggestion, preview, and a refresh trigger.
 */
export function useSuggestionSource(sessionId: string) {
  const [stored, setStored] = useState<{ sessionId: string; value: NextUpSuggestionState | null } | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => { setRevision(value => value + 1) }, [])

  useEffect(() => {
    let cancelled = false
    let pending = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let delay = POLL_INTERVAL_MS
    const controller = new AbortController()
    const schedule = (): void => {
      if (cancelled) return
      timer = setTimeout(read, delay)
    }
    const read = (): void => {
      // Do not pile up requests on a slow mobile connection, nor let older
      // overlapping reads overwrite the newest result.
      if (pending || cancelled) return
      pending = true
      void fetchSuggestionState(sessionId, controller.signal).then((value) => {
        if (cancelled) return
        delay = value?.preview === null || value?.preview === undefined
          ? value?.generating === true ? PREVIEW_POLL_INTERVAL_MS : POLL_INTERVAL_MS
          : PREVIEW_POLL_INTERVAL_MS
        setStored(previous => previous?.sessionId === sessionId && sameState(previous.value, value)
          ? previous : { sessionId, value })
      }).finally(() => {
        pending = false
        schedule()
      })
    }
    read()
    return () => {
      cancelled = true
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId, revision])

  // Never render the old session's suggestion during the render before the
  // effect for the new session has run.
  const current = stored?.sessionId === sessionId ? stored.value : null
  return {
    suggestion: current?.suggestion ?? null,
    preview: current?.preview ?? null,
    generating: current?.generating === true,
    refresh,
  }
}

/**
 * Subscribe to the stored suggestion for one session, polling while mounted.
 * @param sessionId - session whose suggestion is tracked.
 * @returns the latest stored suggestion, or `null` while none is stored.
 */
export function useStoredSuggestion(sessionId: string): NextUpSuggestion | null {
  return useSuggestionSource(sessionId).suggestion
}

/** Whether two read results carry the same suggestion and preview. */
function sameState(left: NextUpSuggestionState | null, right: NextUpSuggestionState | null): boolean {
  if (left === null || right === null) return left === right
  return left.generating === right.generating
    && sameSuggestion(left.suggestion, right.suggestion)
    && samePreview(left.preview, right.preview)
}

/** Whether two reads carry the same suggestion. */
function sameSuggestion(left: NextUpSuggestion | null, right: NextUpSuggestion | null): boolean {
  if (left === null || right === null) return left === right
  return left.turn === right.turn
    && left.baseSeq === right.baseSeq
    && left.acceptKey === right.acceptKey
    && left.route?.provider === right.route?.provider
    && left.route?.model === right.route?.model
    && left.suggestions.length === right.suggestions.length
    && left.suggestions.every((candidate, index) => {
      const other = right.suggestions[index]
      return other !== undefined && candidate.text === other.text && candidate.truncated === other.truncated
        && (candidate.kind ?? 'followup') === (other.kind ?? 'followup')
        && candidate.category === other.category
        && candidate.leverage === other.leverage
    })
}

/** Whether two reads carry the same streaming preview. */
function samePreview(left: NextUpPreview | null, right: NextUpPreview | null): boolean {
  if (left === null || right === null) return left === right
  return left.turn === right.turn
    && left.baseSeq === right.baseSeq
    && left.acceptKey === right.acceptKey
    && left.route?.provider === right.route?.provider
    && left.route?.model === right.route?.model
    && left.suggestions.length === right.suggestions.length
    && left.suggestions.every((candidate, index) => {
      const other = right.suggestions[index]
      return other !== undefined && candidate.text === other.text && candidate.kind === other.kind
        && candidate.category === other.category
        && candidate.leverage === other.leverage
    })
}

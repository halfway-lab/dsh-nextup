/**
 * Shared candidate selection for the composer ghost and toolbar controls.
 *
 * The ghost overlay and the toolbar are separate slot entries that render for
 * the same composer, so the selected candidate index lives in a tiny module
 * store keyed by `sessionId:turn`. A new turn gets a fresh entry (default 0)
 * without any explicit reset, and both components re-render on selection.
 * @module dsh-nextup/browser/candidate-selection
 */

import { useCallback, useEffect, useState } from 'react'

/** Selection index per `sessionId:turn` key. Bounded to avoid unbounded growth. */
const selected = new Map<string, number>()
const MAX_TRACKED_KEYS = 200
const listeners = new Set<() => void>()

/** Notify both mounted consumers after a selection change. */
function emit(): void {
  for (const listener of listeners) listener()
}

/**
 * Stable selection key for one session turn, or `null` when no turn is known.
 * @param sessionId - session id.
 * @param turn - turn number carried by the suggestion or preview.
 */
export function candidateSelectionKey(sessionId: string, turn: number | null | undefined): string | null {
  return typeof turn === 'number' ? `${sessionId}:${String(turn)}` : null
}

/**
 * Read and update the selected candidate index for one turn.
 * @param key - selection key from {@link candidateSelectionKey}.
 * @param count - number of candidates currently offered.
 * @returns the clamped selected index and a setter.
 */
export function useCandidateSelection(
  key: string | null,
  count: number,
): { readonly index: number; readonly select: (next: number) => void } {
  const read = useCallback((): number => {
    if (key === null || count <= 0) return 0
    const raw = selected.get(key) ?? 0
    return ((raw % count) + count) % count
  }, [key, count])
  const [index, setIndex] = useState<number>(read)

  useEffect(() => {
    const update = (): void => {
      const next = read()
      setIndex(previous => (next === previous ? previous : next))
    }
    update()
    listeners.add(update)
    return () => { listeners.delete(update) }
  }, [read])

  const select = useCallback((next: number): void => {
    if (key === null || count <= 0) return
    const normalized = ((next % count) + count) % count
    if (selected.get(key) === normalized) return
    if (selected.size >= MAX_TRACKED_KEYS) selected.clear()
    selected.set(key, normalized)
    emit()
  }, [key, count])

  return { index: Math.min(index, Math.max(0, count - 1)), select }
}

/**
 * Shared candidate ordering for all composer surfaces.
 *
 * Leverage scores are optional (legacy records have none). Scored candidates
 * come first, descending; equal scores keep the original suggestions order.
 * Unscored candidates follow in original order, except the no-high-value
 * direction fallback note which stays last so it cannot become the default
 * selection when real unscored candidates exist.
 * @module dsh-nextup/browser/candidate-ranking
 */

export interface LeveragedCandidate {
  readonly text: string
  readonly leverage?: number | undefined
}

/** Recognize the prompt's unscored no-high-value-direction fallback note. */
export function isDirectionFallbackNote(candidate: LeveragedCandidate): boolean {
  if (candidate.leverage !== undefined) return false
  const text = candidate.text.trim()
  return text.includes('方向没有高价值投入方向')
    || /no high-value investment direction is available/i.test(text)
}

/**
 * Rank candidates by leverage for display and default selection:
 * - scored candidates first, highest score first; ties keep original index
 * - unscored real candidates next, in original index order
 * - the direction fallback note after them (also by original index)
 * - all-unscored lists with no fallback note keep their original order
 * @param candidates - candidates in model/suggestions order.
 * @returns a new array in ranked order (the input array is not mutated).
 */
export function rankCandidates<T extends LeveragedCandidate>(candidates: readonly T[]): T[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => {
      const leftFallback = isDirectionFallbackNote(left.candidate)
      const rightFallback = isDirectionFallbackNote(right.candidate)
      if (leftFallback !== rightFallback) return leftFallback ? 1 : -1
      if (!leftFallback) {
        const leftScore = left.candidate.leverage
        const rightScore = right.candidate.leverage
        if (leftScore !== undefined && rightScore !== undefined) {
          if (leftScore !== rightScore) return rightScore - leftScore
        } else if (leftScore !== undefined) {
          return -1
        } else if (rightScore !== undefined) {
          return 1
        }
      }
      return left.index - right.index
    })
    .map(item => item.candidate)
}

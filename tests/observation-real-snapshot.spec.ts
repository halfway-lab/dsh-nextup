import { beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkObservationSnapshot, CLEAN_WINDOW_ID, CONFLICT_WINDOW_ID, SNAPSHOT_PATH, SNAPSHOT_SHA256 } from '../scripts/verify-observation-snapshot.mjs'

let check: Awaited<ReturnType<typeof checkObservationSnapshot>>

beforeAll(async () => { check = await checkObservationSnapshot() })

describe('real-snapshot conflict check', () => {
  it('runs both named windows against the same frozen real snapshot and all assertions pass', () => {
    expect(check.ok).toBe(true)
    expect(check.checks.every(entry => entry.ok)).toBe(true)
    expect(check.snapshot.contentSha256).toBe(SNAPSHOT_SHA256)
    expect(check.snapshot.counts).toEqual({ feedbackRecords: 47, exposureRecords: 123, storedSuggestions: 20 })
    expect(check.reports.conflict.window.profile).toBe('conflict')
    expect(check.reports.clean.window.profile).toBe('non-conflict')
    expect(check.reports.conflict.window.id).toBe(CONFLICT_WINDOW_ID)
    expect(check.reports.clean.window.id).toBe(CLEAN_WINDOW_ID)
  })

  it('conflict window includes c65 and reports accepted-coverage as the representativeness blocker', () => {
    const conflict = check.reports.conflict
    expect(conflict.acceptedExposed).toMatchObject({
      accepted: 25, exposed: 94, acceptedSignals: 32, legacyAccepted: 7, acceptedCoverage: 0.78125,
    })
    expect(conflict.representativeness.status).toBe('not-representative')
    expect(conflict.representativeness.blockers).toEqual(['accepted-coverage'])
    expect(conflict.blockers).toEqual(['accepted-coverage', 'exposure', 'displayAck'])
    expect(conflict.attribution.byCause).toEqual({
      recoverable: 0, overwritten: 7, 'missing-suggestion-record': 0, 'candidate-not-found': 0, other: 0,
    })
    expect(conflict.attribution.triggers).toEqual([])
    expect(conflict.attribution.conclusionBlocked).toBe(false)
    expect(conflict.ranking).toMatchObject({ eligible: false, status: 'not-evaluable' })
    expect(conflict.visibility.status).toBe('unverified')
    expect(conflict.visibility.exposureBeforeFeedback.share).toBe(0.6875)
    expect(conflict.visibility.exposureBeforeFeedback.pass).toBe(false)
    expect(conflict.claim.level).toBe('descriptive-only')
    expect(check.cohorts.c65.conflict.unbackedAccepted).toBe(2)
    expect(check.cohorts.c65.conflict.acceptedSignals).toBe(13)
  })

  it('clean window is representative, has only displayAck blocker and yields persisted-exposure association only', () => {
    const clean = check.reports.clean
    expect(clean.acceptedExposed).toMatchObject({ accepted: 31, exposed: 72, acceptedSignals: 31, legacyAccepted: 0, acceptedCoverage: 1 })
    expect(clean.representativeness.status).toBe('representative-of-logged-pool')
    expect(clean.representativeness.blockers).toEqual([])
    expect(clean.blockers).toEqual(['displayAck'])
    expect(clean.ranking).toMatchObject({ eligible: true, status: 'positive-association-only', causalClaimSupported: false })
    expect(clean.ranking.top1).toEqual({ exposed: 43, accepted: 31, acceptedRate: 31 / 43 })
    expect(clean.ranking.other).toEqual({ exposed: 29, accepted: 0, acceptedRate: 0 })
    expect(clean.claim).toMatchObject({
      level: 'persisted-exposure-association-only', blockerConsistent: true,
      seenConfirmedClaimSupported: false, causalClaimSupported: false,
    })
    expect(check.cohorts.c65.clean.unbackedAccepted).toBe(0)
  })

  it('deleting the displayAck blocker from the clean report downgrades the claim instead of upgrading it', () => {
    expect(check.displayAckCounterfactual.baselineClaimLevel).toBe('persisted-exposure-association-only')
    expect(check.displayAckCounterfactual.afterDeletingDisplayAckBlocker).toBe('invalid-blocker-set')
    expect(check.displayAckCounterfactual.blockersAfterDeletingDisplayAck).toEqual([])
    expect(check.displayAckCounterfactual.visibilityAfterDeletingDisplayAck).toBe('unverified')
    expect(check.displayAckCounterfactual.baselineClaimLevel).not.toBe(check.displayAckCounterfactual.afterDeletingDisplayAckBlocker)
  })

  it('removing one accepted pre-feedback exposure from W2 creates the real coverage/exposure blocker downgrade', () => {
    const m = check.acceptedExposureRemovalCounterfactual
    expect(m.removed).toMatchObject({ sessionId: 'session-c65bca1d-d448-40a0-b214-98cb4ea7b98a', turn: 110, baseSeq: 16005, candidateIndex: 0 })
    expect(m.baselineSummary).toMatchObject({
      exposureBeforeFeedback: 30 / 31, blockers: ['displayAck'], representativeness: 'representative-of-logged-pool',
      ranking: 'positive-association-only', claim: { level: 'persisted-exposure-association-only' },
    })
    expect(m.afterSummary.exposureBeforeFeedback).toBe(29 / 31)
    expect(m.afterSummary.exposureBeforeFeedback).toBeLessThan(0.95)
    expect(m.afterSummary.representativeness).toBe('not-representative')
    expect(m.afterSummary.representativenessBlockers).toEqual(['accepted-coverage'])
    expect(m.afterSummary.blockers).toEqual(['accepted-coverage', 'exposure', 'displayAck'])
    expect(m.afterSummary.claim.level).toBe('descriptive-only')
    expect(m.afterSummary.ranking).toBe('not-evaluable')
    expect(m.afterSummary.acceptedCoverage).toBeCloseTo(30 / 31)
    const after = check.reports.acceptedExposureRemoval
    expect(after.visibility.exposureBeforeFeedback).toMatchObject({
      acceptedFeedbackRows: 31, matchedAcceptedFeedbackRows: 30, exposureCreatedOnOrBeforeFeedback: 29, share: 29 / 31, pass: false,
    })
    expect(after.acceptedExposed).toMatchObject({ accepted: 30, exposed: 71, acceptedSignals: 31, unbackedAccepted: 1 })
    expect(after.attribution.byCause.overwritten).toBe(1)
    expect(after.claim.reason).toContain('accepted-coverage, exposure')
  })

  it('adds one no-exposure accepted to the W2 snapshot and flips the same decision path to the conflict output', () => {
    const f = check.reverseConflictFixture
    expect(f.contentSha256).toBe('b45ee5339cffe55f20e877a2984356a8f727da52afe86130a10b464c244b9970')
    expect(f.addedFeedback).toMatchObject({ sessionId: 'session-c65bca1d-d448-40a0-b214-98cb4ea7b98a', turn: 105, baseSeq: 14800, candidateIndex: 0, signal: 'accepted' })
    expect(f.baselineSummary).toMatchObject({ accepted: 31, exposed: 72, acceptedSignals: 31, unbackedAccepted: 0, exposureBeforeFeedback: 30 / 31, exposureBeforeFeedbackPass: true, blockers: ['displayAck'], claim: { level: 'persisted-exposure-association-only' } })
    expect(f.afterSummary).toMatchObject({
      accepted: 31, exposed: 72, acceptedSignals: 32, unbackedAccepted: 1, acceptedCoverage: 31 / 32,
      exposureBeforeFeedback: 30 / 32, exposureBeforeFeedbackPass: false,
      representativeness: 'not-representative', representativenessBlockers: ['accepted-coverage'],
      blockers: ['accepted-coverage', 'exposure', 'displayAck'], ranking: 'not-evaluable', claim: { level: 'descriptive-only' },
    })
    const reverse = check.reports.reverseConflict
    expect(reverse.window).toMatchObject({ id: CLEAN_WINDOW_ID, profile: 'non-conflict', included: { feedback: 32 } })
    expect(reverse.visibility.exposureBeforeFeedback).toMatchObject({ acceptedFeedbackRows: 32, matchedAcceptedFeedbackRows: 31, share: 30 / 32, pass: false })
    expect(reverse.attribution.byCause.overwritten).toBe(1)
    expect(reverse.attribution.triggers).toEqual([])
    expect(check.reports.reverseConflictProfile).toMatchObject({
      window: { id: CONFLICT_WINDOW_ID, profile: 'conflict', included: { feedback: 32 } },
      representativeness: { status: 'not-representative', blockers: ['accepted-coverage'] },
      blockers: ['accepted-coverage', 'exposure', 'displayAck'], claim: { level: 'descriptive-only' },
      ranking: { status: 'not-evaluable' }, attribution: { byCause: { overwritten: 7 } },
    })
    const independent = check.independentKnownLimitsDerivation
    expect(independent.derived).toEqual(independent.hardcoded)
    expect(independent.derived.conflict).toEqual({ excludedFeedback: 15, allTimeOverwritten: 7 })
    expect(independent.derived.reverse).toEqual({ excludedFeedback: 16, allTimeOverwritten: 8 })
    expect(independent.movedIntoWindow.derived).toEqual({ excludedFeedback: 15, allTimeOverwritten: 8 })
    expect(independent.movedIntoWindow.includedFeedback).toBe(33)
    expect(independent.movedIntoWindow.hardcodedExcludedWouldFail).toBe(false)
  })

  it('observe:nextup --snapshot is an end-to-end replay for both windows with the same snapshot digest', () => {
    const script = fileURLToPath(new URL('../scripts/observe-nextup.mjs', import.meta.url))
    const run = (window: string) => spawnSync(process.execPath, [script, '--snapshot', SNAPSHOT_PATH, '--window', window], { encoding: 'utf8', timeout: 30000 })
    const conflictRun = run('conflict')
    const cleanRun = run('clean')
    expect(conflictRun.status).toBe(0)
    expect(cleanRun.status).toBe(0)
    const conflict = JSON.parse(conflictRun.stdout)
    const clean = JSON.parse(cleanRun.stdout)
    expect(conflict.snapshot.contentSha256).toBe(SNAPSHOT_SHA256)
    expect(clean.snapshot.contentSha256).toBe(SNAPSHOT_SHA256)
    expect(conflict).toMatchObject({
      window: { id: CONFLICT_WINDOW_ID, profile: 'conflict' },
      representativeness: { status: 'not-representative', blockers: ['accepted-coverage'] },
      blockers: ['accepted-coverage', 'exposure', 'displayAck'], ranking: { status: 'not-evaluable' }, claim: { level: 'descriptive-only' },
    })
    expect(clean).toMatchObject({
      window: { id: CLEAN_WINDOW_ID, profile: 'non-conflict' },
      representativeness: { status: 'representative-of-logged-pool', blockers: [] },
      blockers: ['displayAck'], ranking: { status: 'positive-association-only', eligible: true },
      claim: { level: 'persisted-exposure-association-only' },
    })
    expect(conflict.window.closed).toBe(true)
    expect(clean.window.closed).toBe(true)
  })
})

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
    expect(conflict.blockers).toEqual(['accepted-coverage', 'displayAck'])
    expect(conflict.attribution.byCause).toEqual({
      recoverable: 0, overwritten: 7, 'missing-suggestion-record': 0, 'candidate-not-found': 0, other: 0,
    })
    expect(conflict.attribution.triggers).toEqual([])
    expect(conflict.attribution.conclusionBlocked).toBe(false)
    expect(conflict.ranking).toMatchObject({ eligible: false, status: 'not-evaluable' })
    expect(conflict.visibility.status).toBe('unverified')
    expect(conflict.visibility.exposureBeforeFeedback.share).toBe(0.88)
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
      blockers: ['accepted-coverage', 'displayAck'], ranking: { status: 'not-evaluable' }, claim: { level: 'descriptive-only' },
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

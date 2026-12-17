#!/usr/bin/env node
/**
 * Real snapshot conflict check: same frozen snapshot, conflict vs clean window.
 *
 * This script proves the observation protocol on real boundary data (including
 * the c65… session and 7 overwritten legacy accepted) rather than only on
 * synthetic records. It also asserts the displayAck-blocker-removal downgrade.
 */
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeNextUpFeedback } from '../src/feedback.ts'
import { diagnoseUnbackedAccepted } from '../src/exposure.ts'
import { buildObservationReport, evaluateObservationClaim, OBSERVATION_WINDOWS, readObservationSnapshot } from './observe-nextup.mjs'

export const SNAPSHOT_PATH = fileURLToPath(new URL('../tests/fixtures/nextup-observation-real-snapshot-2026-12-17.json', import.meta.url))
export const SNAPSHOT_SHA256 = '8ce4d5b152883e608d38c9d87330d4b57e68e5d91064bbf56d160b930aae6711'
export const REVERSE_CONFLICT_SNAPSHOT_PATH = fileURLToPath(new URL('../tests/fixtures/nextup-observation-reverse-conflict-2026-12-17.json', import.meta.url))
export const REVERSE_CONFLICT_SHA256 = 'b45ee5339cffe55f20e877a2984356a8f727da52afe86130a10b464c244b9970'
export const CONFLICT_WINDOW_ID = 'v0.7-utc-day-2026-12-16'
export const CLEAN_WINDOW_ID = 'v0.7-post-legacy-2026-12-17'
const C65_SESSION = 'session-c65bca1d-d448-40a0-b214-98cb4ea7b98a'
const B205_SESSION = 'session-b205d4a1-c635-42de-8fce-58bc2c492133'

function reportSummary(report) {
  return {
    id: report.window.id, profile: report.window.profile, closed: report.window.closed,
    accepted: report.acceptedExposed.accepted, exposed: report.acceptedExposed.exposed,
    acceptedRate: report.acceptedExposed.acceptedRate, acceptedCoverage: report.acceptedExposed.acceptedCoverage,
    acceptedSignals: report.acceptedExposed.acceptedSignals, legacyAccepted: report.acceptedExposed.legacyAccepted, unbackedAccepted: report.acceptedExposed.unbackedAccepted,
    representativeness: report.representativeness.status,
    representativenessBlockers: report.representativeness.blockers,
    blockers: report.blockers,
    attributionByCause: report.attribution.byCause,
    visibility: report.visibility.status,
    exposureBeforeFeedback: report.visibility.exposureBeforeFeedback.share, exposureBeforeFeedbackPass: report.visibility.exposureBeforeFeedback.pass,
    ranking: report.ranking.status, rankingEligible: report.ranking.eligible,
    top1: report.ranking.top1, other: report.ranking.other, differenceCi95: report.ranking.differenceCi95,
    claim: report.claim,
  }
}

/** Run the same builder for both named windows on one frozen snapshot. */
export async function checkObservationSnapshot(snapshotPath = SNAPSHOT_PATH) {
  const snapshot = await readObservationSnapshot(snapshotPath)
  const reverseSnapshot = await readObservationSnapshot(REVERSE_CONFLICT_SNAPSHOT_PATH)
  const now = Date.parse(snapshot.capturedAt)
  const defs = { conflict: OBSERVATION_WINDOWS[CONFLICT_WINDOW_ID], compared: OBSERVATION_WINDOWS[CLEAN_WINDOW_ID] }
  const reportFor = (definition) => buildObservationReport({
    feedbackRecords: snapshot.feedbackRecords, exposureRecords: snapshot.exposureRecords,
    storedSuggestions: snapshot.storedSuggestions, now,
    windowStart: definition.start, windowEnd: definition.end, windowId: definition.id,
  })
  const conflict = reportFor(defs.conflict)
  const compared = reportFor(defs.compared)
  const fwindow = (report) => snapshot.feedbackRecords.filter(row => row.createdAt >= Date.parse(report.window.start) && row.createdAt < Date.parse(report.window.end))
  const ewindow = (report) => snapshot.exposureRecords.filter(row => row.createdAt >= Date.parse(report.window.start) && row.createdAt < Date.parse(report.window.end))
  const conflictSummary = summarizeNextUpFeedback(fwindow(conflict), ewindow(conflict))
  const cleanSummary = summarizeNextUpFeedback(fwindow(compared), ewindow(compared))
  const c65Conflict = conflictSummary.exposure.bySession[C65_SESSION]
  const c65Clean = cleanSummary.exposure.bySession[C65_SESSION]

  const checks = []
  const expect = (id, actual, expected) => { const ok = JSON.stringify(actual) === JSON.stringify(expected); checks.push({ id, ok, actual, expected }) }
  const close = (id, actual, expected, eps = 1e-12) => { const ok = typeof actual === 'number' && Math.abs(actual - expected) <= eps; checks.push({ id, ok, actual, expected }) }
  const truth = (id, value) => { checks.push({ id, ok: value === true, actual: value, expected: true }) }

  expect('snapshot.sha256', snapshot.contentSha256, SNAPSHOT_SHA256)
  expect('snapshot.counts', snapshot.counts, { feedbackRecords: 47, exposureRecords: 123, storedSuggestions: 20 })
  expect('window.conflict.id', conflict.window.id, CONFLICT_WINDOW_ID)
  expect('window.conflict.profile', conflict.window.profile, 'conflict')
  truth('window.conflict.closed', conflict.window.closed)
  expect('window.conflict.included', conflict.window.included, { feedback: 32, exposureRows: 94, selectableExposures: 94 })
  expect('window.conflict.accepted', conflict.acceptedExposed.accepted, 25)
  expect('window.conflict.exposed', conflict.acceptedExposed.exposed, 94)
  expect('window.conflict.acceptedSignals', conflict.acceptedExposed.acceptedSignals, 32)
  expect('window.conflict.legacyAccepted', conflict.acceptedExposed.legacyAccepted, 7)
  close('window.conflict.acceptedCoverage', conflict.acceptedExposed.acceptedCoverage, 0.78125)
  expect('window.conflict.representativeness', conflict.representativeness.status, 'not-representative')
  expect('window.conflict.representativenessBlockers', conflict.representativeness.blockers, ['accepted-coverage'])
  expect('window.conflict.blockers', conflict.blockers, ['accepted-coverage', 'exposure', 'displayAck'])
  expect('window.conflict.ranking', conflict.ranking.status, 'not-evaluable')
  expect('window.conflict.rankingEligible', conflict.ranking.eligible, false)
  expect('window.conflict.attribution.overwritten', conflict.attribution.byCause.overwritten, 7)
  expect('window.conflict.attribution.triggers', conflict.attribution.triggers, [])
  expect('window.conflict.claim.level', conflict.claim.level, 'descriptive-only')
  close('window.conflict.exposureBeforeFeedback', conflict.visibility.exposureBeforeFeedback.share, 0.6875)
  expect('window.conflict.exposureBeforeFeedbackPass', conflict.visibility.exposureBeforeFeedback.pass, false)

  expect('window.clean.id', compared.window.id, CLEAN_WINDOW_ID)
  expect('window.clean.profile', compared.window.profile, 'non-conflict')
  truth('window.clean.closed', compared.window.closed)
  expect('window.clean.included', compared.window.included, { feedback: 31, exposureRows: 72, selectableExposures: 72 })
  expect('window.clean.accepted', compared.acceptedExposed.accepted, 31)
  expect('window.clean.exposed', compared.acceptedExposed.exposed, 72)
  expect('window.clean.acceptedSignals', compared.acceptedExposed.acceptedSignals, 31)
  expect('window.clean.legacyAccepted', compared.acceptedExposed.legacyAccepted, 0)
  close('window.clean.acceptedCoverage', compared.acceptedExposed.acceptedCoverage, 1)
  expect('window.clean.representativeness', compared.representativeness.status, 'representative-of-logged-pool')
  expect('window.clean.representativenessBlockers', compared.representativeness.blockers, [])
  expect('window.clean.blockers', compared.blockers, ['displayAck'])
  expect('window.clean.ranking', compared.ranking.status, 'positive-association-only')
  expect('window.clean.rankingEligible', compared.ranking.eligible, true)
  expect('window.clean.attribution.overwritten', compared.attribution.byCause.overwritten, 0)
  expect('window.clean.claim.level', compared.claim.level, 'persisted-exposure-association-only')
  expect('window.clean.claim.seenConfirmedClaimSupported', compared.claim.seenConfirmedClaimSupported, false)
  expect('window.clean.claim.causalClaimSupported', compared.claim.causalClaimSupported, false)
  expect('window.clean.top1', compared.ranking.top1, { exposed: 43, accepted: 31, acceptedRate: 31 / 43 })
  expect('window.clean.other', compared.ranking.other, { exposed: 29, accepted: 0, acceptedRate: 0 })
  close('window.clean.exposureBeforeFeedback', compared.visibility.exposureBeforeFeedback.share, 30 / 31)

  truth('cohort.c65.inConflict', c65Conflict !== undefined)
  expect('cohort.c65.conflict.unbackedAccepted', c65Conflict?.unbackedAccepted, 2)
  expect('cohort.c65.conflict.acceptedSignals', c65Conflict?.acceptedSignals, 13)
  expect('cohort.c65.conflict.exposed', c65Conflict?.exposed, 19)
  truth('cohort.c65.inClean', c65Clean !== undefined)
  expect('cohort.c65.clean.unbackedAccepted', c65Clean?.unbackedAccepted, 0)
  expect('cohort.c65.clean.exposed', c65Clean?.exposed, 29)
  const bySession = conflict.knownLimits.find(item => item.id === 'overwrittenLegacyAccepted').bySession
  expect('knownLimits.overwrittenTotal', conflict.knownLimits.find(item => item.id === 'overwrittenLegacyAccepted').allTimeCount, 7)
  expect('knownLimits.overwrittenBySession', bySession.map(item => [item.sessionId, item.count]), [[B205_SESSION, 5], [C65_SESSION, 2]])
  expect('knownLimits.displayAck', conflict.knownLimits.find(item => item.id === 'displayAck').status, 'unverified')

  const stripped = { ...compared, blockers: compared.blockers.filter(blocker => blocker !== 'displayAck') }
  const claimAfterStripping = evaluateObservationClaim(stripped)
  expect('counterfactual.afterDeleteBlocker.blockers', stripped.blockers, [])
  expect('counterfactual.afterDeleteBlocker.visibility', stripped.visibility.status, 'unverified')
  expect('counterfactual.afterDeleteBlocker.claimLevel', claimAfterStripping.level, 'invalid-blocker-set')
  expect('counterfactual.afterDeleteBlocker.blockerConsistent', claimAfterStripping.blockerConsistent, false)
  expect('counterfactual.afterDeleteBlocker.seenConfirmedClaimSupported', claimAfterStripping.seenConfirmedClaimSupported, false)
  expect('counterfactual.afterDeleteBlocker.causalClaimSupported', claimAfterStripping.causalClaimSupported, false)
  truth('counterfactual.isDowngrade', claimAfterStripping.level !== compared.claim.level)

  // The only actually reachable degradation path in W2: remove one currently
  // accepted, pre-feedback exposure row from the same snapshot (not a blocker
  // string). The accepted feedback remains, so it becomes unbacked accepted.
  const cleanStart = Date.parse(compared.window.start)
  const cleanEnd = Date.parse(compared.window.end)
  const cleanFeedback = snapshot.feedbackRecords.filter(row => row.createdAt >= cleanStart && row.createdAt < cleanEnd)
  const cleanExposures = snapshot.exposureRecords.filter(row => row.createdAt >= cleanStart && row.createdAt < cleanEnd)
  const cleanExposureMap = new Map(cleanExposures.filter(row => row.selectable).map(row => [JSON.stringify([row.sessionId, row.turn, row.baseSeq, row.candidateIndex]), row]))
  const removalChoice = cleanFeedback
    .filter(row => row.signal === 'accepted' && row.candidateIndex !== null)
    .map(row => ({ feedback: row, exposure: cleanExposureMap.get(JSON.stringify([row.sessionId, row.turn, row.baseSeq, row.candidateIndex])) }))
    .filter(item => item.exposure !== undefined && item.exposure.createdAt <= item.feedback.createdAt)
    .sort((left, right) => left.feedback.createdAt - right.feedback.createdAt || String(left.feedback.sessionId).localeCompare(String(right.feedback.sessionId)) || left.feedback.turn - right.feedback.turn)[0]
  if (removalChoice === undefined) throw new Error('no accepted pre-feedback exposure found for counterfactual')
  const removalKey = [removalChoice.feedback.sessionId, removalChoice.feedback.turn, removalChoice.feedback.baseSeq, removalChoice.feedback.candidateIndex]
  const removalExposureKey = JSON.stringify(removalKey)
  const afterRemovalExposures = snapshot.exposureRecords.filter(row => JSON.stringify([row.sessionId, row.turn, row.baseSeq, row.candidateIndex]) !== removalExposureKey)
  const afterRemoval = buildObservationReport({
    feedbackRecords: snapshot.feedbackRecords, exposureRecords: afterRemovalExposures,
    storedSuggestions: snapshot.storedSuggestions, now, windowStart: compared.window.start,
    windowEnd: compared.window.end, windowId: compared.window.id,
  })
  const afterRemovalFeedback = afterRemoval.visibility.exposureBeforeFeedback
  expect('exposureRemoval.baseline.share', compared.visibility.exposureBeforeFeedback.share, 30 / 31)
  expect('exposureRemoval.baseline.pass', compared.visibility.exposureBeforeFeedback.pass, true)
  expect('exposureRemoval.removed.session', removalChoice.feedback.sessionId, C65_SESSION)
  expect('exposureRemoval.removed.turn', removalChoice.feedback.turn, 110)
  expect('exposureRemoval.removed.baseSeq', removalChoice.feedback.baseSeq, 16005)
  expect('exposureRemoval.removed.candidateIndex', removalChoice.feedback.candidateIndex, 0)
  expect('exposureRemoval.after.share', afterRemovalFeedback.share, 29 / 31)
  truth('exposureRemoval.after.shareBelow095', afterRemovalFeedback.share < 0.95)
  expect('exposureRemoval.after.pass', afterRemovalFeedback.pass, false)
  expect('exposureRemoval.after.acceptedFeedbackRows', afterRemovalFeedback.acceptedFeedbackRows, 31)
  expect('exposureRemoval.after.accepted', afterRemoval.acceptedExposed.accepted, 30)
  expect('exposureRemoval.after.exposed', afterRemoval.acceptedExposed.exposed, 71)
  expect('exposureRemoval.after.acceptedSignals', afterRemoval.acceptedExposed.acceptedSignals, 31)
  expect('exposureRemoval.after.unbackedAccepted', afterRemoval.acceptedExposed.unbackedAccepted, 1)
  close('exposureRemoval.after.acceptedCoverage', afterRemoval.acceptedExposed.acceptedCoverage, 30 / 31)
  expect('exposureRemoval.after.representativeness', afterRemoval.representativeness.status, 'not-representative')
  expect('exposureRemoval.after.representativenessBlockers', afterRemoval.representativeness.blockers, ['accepted-coverage'])
  expect('exposureRemoval.after.blockers', afterRemoval.blockers, ['accepted-coverage', 'exposure', 'displayAck'])
  expect('exposureRemoval.after.claimLevel', afterRemoval.claim.level, 'descriptive-only')
  expect('exposureRemoval.after.ranking', afterRemoval.ranking.status, 'not-evaluable')
  expect('exposureRemoval.after.rankingEligible', afterRemoval.ranking.eligible, false)
  expect('exposureRemoval.after.attribution.overwritten', afterRemoval.attribution.byCause.overwritten, 1)
  expect('exposureRemoval.after.attribution.triggers', afterRemoval.attribution.triggers, [])
  expect('exposureRemoval.after.top1', afterRemoval.ranking.top1, { exposed: 42, accepted: 30, acceptedRate: 30 / 42 })
  expect('exposureRemoval.after.other', afterRemoval.ranking.other, { exposed: 29, accepted: 0, acceptedRate: 0 })
  truth('exposureRemoval.changedClaimLevel', afterRemoval.claim.level !== compared.claim.level)

  // Reverse determination: add exactly one accepted feedback record with NO
  // exposure to the unchanged W2 snapshot. The same builder/decision path
  // (same window id and profile, no fixture-specific branch) must downgrade.
  const reverseConflict = buildObservationReport({
    feedbackRecords: reverseSnapshot.feedbackRecords, exposureRecords: reverseSnapshot.exposureRecords,
    storedSuggestions: reverseSnapshot.storedSuggestions, now,
    windowStart: OBSERVATION_WINDOWS[CLEAN_WINDOW_ID].start,
    windowEnd: OBSERVATION_WINDOWS[CLEAN_WINDOW_ID].end, windowId: CLEAN_WINDOW_ID,
  })
  const reverseAdded = reverseSnapshot.feedbackRecords.filter(record => !snapshot.feedbackRecords.some(original => JSON.stringify(original) === JSON.stringify(record)))
  expect('reverse.snapshot.sha256', reverseSnapshot.contentSha256, REVERSE_CONFLICT_SHA256)
  expect('reverse.snapshot.counts', reverseSnapshot.counts, { feedbackRecords: 48, exposureRecords: 123, storedSuggestions: 20 })
  expect('reverse.feedbackDelta.count', reverseAdded.length, 1)
  expect('reverse.feedbackDelta.record', reverseAdded[0], { version: 1, sessionId: C65_SESSION, turn: 105, baseSeq: 14800, signal: 'accepted', candidateIndex: 0, candidateText: '<redacted>', kind: 'proactive', category: 'correctness', leverage: 82, createdAt: Date.parse('2026-12-17T04:30:00.000Z') })
  expect('reverse.exposureUnchanged', JSON.stringify(reverseSnapshot.exposureRecords) === JSON.stringify(snapshot.exposureRecords), true)
  expect('reverse.addedHasNoExposure', reverseSnapshot.exposureRecords.some(row => row.sessionId === reverseAdded[0]?.sessionId && row.turn === reverseAdded[0]?.turn && row.baseSeq === reverseAdded[0]?.baseSeq && row.candidateIndex === reverseAdded[0]?.candidateIndex), false)
  expect('reverse.window.id', reverseConflict.window.id, CLEAN_WINDOW_ID)
  expect('reverse.window.profile', reverseConflict.window.profile, 'non-conflict')
  expect('reverse.window.includedFeedback', reverseConflict.window.included.feedback, 32)
  expect('reverse.accepted', reverseConflict.acceptedExposed.accepted, 31)
  expect('reverse.exposed', reverseConflict.acceptedExposed.exposed, 72)
  expect('reverse.acceptedSignals', reverseConflict.acceptedExposed.acceptedSignals, 32)
  expect('reverse.unbackedAccepted', reverseConflict.acceptedExposed.unbackedAccepted, 1)
  expect('reverse.acceptedCoverage', reverseConflict.acceptedExposed.acceptedCoverage, 31 / 32)
  expect('reverse.exposureBeforeFeedback', reverseConflict.visibility.exposureBeforeFeedback, { acceptedFeedbackRows: 32, matchedAcceptedFeedbackRows: 31, exposureCreatedOnOrBeforeFeedback: 30, share: 30 / 32, threshold: 0.95, pass: false })
  expect('reverse.representativeness', reverseConflict.representativeness.status, 'not-representative')
  expect('reverse.representativenessBlockers', reverseConflict.representativeness.blockers, ['accepted-coverage'])
  expect('reverse.blockers', reverseConflict.blockers, ['accepted-coverage', 'exposure', 'displayAck'])
  expect('reverse.claim.level', reverseConflict.claim.level, 'descriptive-only')
  expect('reverse.claim.blockerConsistent', reverseConflict.claim.blockerConsistent, true)
  expect('reverse.ranking', reverseConflict.ranking.status, 'not-evaluable')
  expect('reverse.rankingEligible', reverseConflict.ranking.eligible, false)
  expect('reverse.attribution.overwritten', reverseConflict.attribution.byCause.overwritten, 1)
  expect('reverse.attribution.triggers', reverseConflict.attribution.triggers, [])
  expect('reverse.knownLimits.overwrittenTotal', reverseConflict.knownLimits.find(item => item.id === 'overwrittenLegacyAccepted').allTimeCount, 8)
  truth('reverse.changedClaimLevel', reverseConflict.claim.level !== compared.claim.level)
  truth('reverse.downgradedFromBaseline', reverseConflict.blockers.length > compared.blockers.length)

  // Same reverse-conflict fixture, now run through the conflict window/profile.
  // This is the same buildObservationReport call with windowStart/end/id flipped;
  // no profile-specific decision branch exists. The added accepted is outside
  // W1 by time, so this equals the original W1 conflict report, and its blockers
  // and claim must be computed rather than inherited from the non-conflict path.
  const conflictDef = OBSERVATION_WINDOWS[CONFLICT_WINDOW_ID]
  const reverseConflictProfile = buildObservationReport({
    feedbackRecords: reverseSnapshot.feedbackRecords, exposureRecords: reverseSnapshot.exposureRecords,
    storedSuggestions: reverseSnapshot.storedSuggestions, now,
    windowStart: conflictDef.start, windowEnd: conflictDef.end, windowId: CONFLICT_WINDOW_ID,
  })
  expect('reverseConflictProfile.window.id', reverseConflictProfile.window.id, CONFLICT_WINDOW_ID)
  expect('reverseConflictProfile.window.profile', reverseConflictProfile.window.profile, 'conflict')
  expect('reverseConflictProfile.window.includedFeedback', reverseConflictProfile.window.included.feedback, 32)
  expect('reverseConflictProfile.accepted', reverseConflictProfile.acceptedExposed.accepted, 25)
  expect('reverseConflictProfile.exposed', reverseConflictProfile.acceptedExposed.exposed, 94)
  expect('reverseConflictProfile.acceptedSignals', reverseConflictProfile.acceptedExposed.acceptedSignals, 32)
  close('reverseConflictProfile.acceptedCoverage', reverseConflictProfile.acceptedExposed.acceptedCoverage, 0.78125)
  expect('reverseConflictProfile.exposureBeforeFeedback', reverseConflictProfile.visibility.exposureBeforeFeedback.share, 0.6875)
  expect('reverseConflictProfile.representativeness', reverseConflictProfile.representativeness.status, 'not-representative')
  expect('reverseConflictProfile.representativenessBlockers', reverseConflictProfile.representativeness.blockers, ['accepted-coverage'])
  expect('reverseConflictProfile.blockers', reverseConflictProfile.blockers, ['accepted-coverage', 'exposure', 'displayAck'])
  expect('reverseConflictProfile.claim.level', reverseConflictProfile.claim.level, 'descriptive-only')
  expect('reverseConflictProfile.claim.blockerConsistent', reverseConflictProfile.claim.blockerConsistent, true)
  expect('reverseConflictProfile.ranking', reverseConflictProfile.ranking.status, 'not-evaluable')
  expect('reverseConflictProfile.attribution.overwritten', reverseConflictProfile.attribution.byCause.overwritten, 7)
  expect('reverseConflictProfile.excludedFeedback', reverseConflictProfile.window.excluded.feedback, 16)
  expect('reverseConflictProfile.knownLimits.overwrittenTotal', reverseConflictProfile.knownLimits.find(item => item.id === 'overwrittenLegacyAccepted').allTimeCount, 8)
  const conflictDecisionCore = report => JSON.stringify({ accepted: report.acceptedExposed.accepted, exposed: report.acceptedExposed.exposed, acceptedSignals: report.acceptedExposed.acceptedSignals, acceptedCoverage: report.acceptedExposed.acceptedCoverage, representativeness: report.representativeness.status, representativenessBlockers: report.representativeness.blockers, blockers: report.blockers, visibility: report.visibility.exposureBeforeFeedback.share, attribution: report.attribution.byCause, ranking: report.ranking.status, claim: report.claim.level })
  truth('reverseConflictProfile.sameDecisionCoreAsOriginalConflict', conflictDecisionCore(reverseConflictProfile) === conflictDecisionCore(conflict))
  truth('reverseConflictProfile.downgradedOnBothProfiles', reverseConflictProfile.claim.level === 'descriptive-only' && reverseConflict.claim.level === 'descriptive-only' && reverseConflictProfile.blockers.includes('accepted-coverage') && reverseConflictProfile.blockers.includes('exposure'))

  // Independent all-time derivation: call diagnoseUnbackedAccepted and raw
  // timestamp filtering directly, not report.knownLimits / report.window.
  const conflictDiagnosis = diagnoseUnbackedAccepted(snapshot.feedbackRecords, snapshot.exposureRecords, snapshot.storedSuggestions)
  const reverseDiagnosis = diagnoseUnbackedAccepted(reverseSnapshot.feedbackRecords, reverseSnapshot.exposureRecords, reverseSnapshot.storedSuggestions)
  const outsideWindow = (records, definition) => records.filter(record => record.createdAt < Date.parse(definition.start) || record.createdAt >= Date.parse(definition.end)).length
  const derivedConflict = { excludedFeedback: outsideWindow(snapshot.feedbackRecords, conflictDef), allTimeOverwritten: conflictDiagnosis.byCause.overwritten }
  const derivedReverse = { excludedFeedback: outsideWindow(reverseSnapshot.feedbackRecords, conflictDef), allTimeOverwritten: reverseDiagnosis.byCause.overwritten }
  expect('independent.conflict.excludedFeedback', derivedConflict.excludedFeedback, 15)
  expect('independent.conflict.allTimeOverwritten', derivedConflict.allTimeOverwritten, 7)
  expect('independent.reverse.excludedFeedback', derivedReverse.excludedFeedback, 16)
  expect('independent.reverse.allTimeOverwritten', derivedReverse.allTimeOverwritten, 8)
  expect('independent.agreesReport.conflict.excludedFeedback', derivedConflict.excludedFeedback === conflict.window.excluded.feedback, true)
  expect('independent.agreesReport.conflict.allTimeOverwritten', derivedConflict.allTimeOverwritten === conflict.knownLimits.find(item => item.id === 'overwrittenLegacyAccepted').allTimeCount, true)
  expect('independent.agreesReport.reverse.excludedFeedback', derivedReverse.excludedFeedback === reverseConflictProfile.window.excluded.feedback, true)
  expect('independent.agreesReport.reverse.allTimeOverwritten', derivedReverse.allTimeOverwritten === reverseConflictProfile.knownLimits.find(item => item.id === 'overwrittenLegacyAccepted').allTimeCount, true)

  // Red control: move the reverse fixture's added accepted (turn 105) inside
  // the conflict window in memory. Then the independently derived
  // excludedFeedback is 15 (not the hardcoded 16), so the conflict-profile
  // assertion must fail; allTimeOverwritten stays 8.
  const movedCreatedAt = Date.parse('2026-12-16T23:30:00.000Z')
  const movedReverseFeedback = reverseSnapshot.feedbackRecords.map(record => JSON.stringify(record) === JSON.stringify(reverseAdded[0]) ? { ...record, createdAt: movedCreatedAt } : record)
  const movedReverseReport = buildObservationReport({
    feedbackRecords: movedReverseFeedback, exposureRecords: reverseSnapshot.exposureRecords,
    storedSuggestions: reverseSnapshot.storedSuggestions, now,
    windowStart: conflictDef.start, windowEnd: conflictDef.end, windowId: CONFLICT_WINDOW_ID,
  })
  const movedReverseDiagnosis = diagnoseUnbackedAccepted(movedReverseFeedback, reverseSnapshot.exposureRecords, reverseSnapshot.storedSuggestions)
  const derivedMoved = { excludedFeedback: outsideWindow(movedReverseFeedback, conflictDef), allTimeOverwritten: movedReverseDiagnosis.byCause.overwritten }
  expect('movedIntoWindow.createdAtInside', Date.parse(conflictDef.start) <= movedCreatedAt && movedCreatedAt < Date.parse(conflictDef.end), true)
  expect('movedIntoWindow.includedFeedback', movedReverseReport.window.included.feedback, 33)
  expect('movedIntoWindow.excludedFeedback', derivedMoved.excludedFeedback, 15)
  expect('movedIntoWindow.allTimeOverwritten', derivedMoved.allTimeOverwritten, 8)
  expect('movedIntoWindow.hardcodedExcludedWouldFail', derivedMoved.excludedFeedback === 16, false)
  expect('movedIntoWindow.hardcodedOverwrittenStillMatches', derivedMoved.allTimeOverwritten === 8, true)
  truth('movedIntoWindow.redAssertionFails', derivedMoved.excludedFeedback !== 16 && movedReverseReport.window.excluded.feedback !== 16)

  return {
    kind: 'nextup-observation-snapshot-conflict-check',
    version: 1,
    ok: checks.every(check => check.ok),
    snapshot: { path: 'tests/fixtures/nextup-observation-real-snapshot-2026-12-17.json', capturedAt: snapshot.capturedAt, contentSha256: snapshot.contentSha256, counts: snapshot.counts },
    windows: { conflict: reportSummary(conflict), clean: reportSummary(compared) },
    independentKnownLimitsDerivation: {
      method: 'diagnoseUnbackedAccepted(all records) + raw timestamp outside-window count, independent of report.knownLimits/report.window.excluded',
      hardcoded: { conflict: { excludedFeedback: 15, allTimeOverwritten: 7 }, reverse: { excludedFeedback: 16, allTimeOverwritten: 8 } },
      derived: { conflict: derivedConflict, reverse: derivedReverse },
      movedIntoWindow: { createdAt: movedCreatedAt, derived: derivedMoved, includedFeedback: movedReverseReport.window.included.feedback, hardcodedExcludedWouldFail: derivedMoved.excludedFeedback === 16 },
    },
    reverseConflictProfile: {
      fixtureId: reverseSnapshot.fixtureId, windowId: CONFLICT_WINDOW_ID, profile: 'conflict',
      summary: reportSummary(reverseConflictProfile),
      note: 'Same reverse-conflict fixture through the conflict profile. add accepted is outside W1; blockers/claim are from actual computation and equal the original conflict report.',
    },
    reverseConflictFixture: {
      fixtureId: reverseSnapshot.fixtureId, path: 'tests/fixtures/nextup-observation-reverse-conflict-2026-12-17.json',
      contentSha256: reverseSnapshot.contentSha256, derivedFromSha256: SNAPSHOT_SHA256,
      addedFeedback: reverseAdded[0], baselineSummary: reportSummary(compared), afterSummary: reportSummary(reverseConflict),
      note: 'Second known-conflict fixture: W2 snapshot plus exactly one accepted feedback with no exposure. Same window/profile and same decision code; only the data changed.',
    },
    cohorts: { c65: { conflict: c65Conflict, clean: c65Clean } },
    acceptedExposureRemovalCounterfactual: {
      kind: 'remove-one-accepted-exposure',
      removed: {
        sessionId: removalChoice.feedback.sessionId, turn: removalChoice.feedback.turn,
        baseSeq: removalChoice.feedback.baseSeq, candidateIndex: removalChoice.feedback.candidateIndex,
        feedbackCreatedAt: removalChoice.feedback.createdAt, exposureCreatedAt: removalChoice.exposure.createdAt,
      },
      baselineSummary: reportSummary(compared), afterSummary: reportSummary(afterRemoval),
      note: 'Only the exposure row was removed; feedback remains accepted. accepted-coverage and exposure blockers appear and claim.level drops to descriptive-only. This is W2\'s only actually reachable degradation path (share 30/31 -> 29/31; acceptedCoverage 30/31 = 0.9677).',
    },
    displayAckCounterfactual: {
      baselineClaimLevel: compared.claim.level,
      afterDeletingDisplayAckBlocker: claimAfterStripping.level,
      blockersAfterDeletingDisplayAck: stripped.blockers,
      visibilityAfterDeletingDisplayAck: stripped.visibility.status,
      note: 'Deleting a blocker string alone must downgrade to invalid-blocker-set, not upgrade to seen-confirmed; visibility.status remains authoritative.',
    },
    checks,
    reports: { conflict, clean: compared, acceptedExposureRemoval: afterRemoval, reverseConflict, reverseConflictProfile },
  }
}

export async function main() {
  const args = process.argv.slice(2)
  const outIndex = args.indexOf('--out')
  const result = await checkObservationSnapshot()
  const json = JSON.stringify(result, null, 2) + '\n'
  if (outIndex >= 0 && args[outIndex + 1] !== undefined) await writeFile(resolve(args[outIndex + 1]), json)
  if (!args.includes('--quiet')) process.stdout.write(json)
  process.stderr.write('verify:observation:snapshot ' + (result.ok ? 'PASS' : 'FAIL') + ' (' + result.checks.filter(c => c.ok).length + '/' + result.checks.length + ' checks)' + '\n')
  if (!result.ok) process.exitCode = 1
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) await main()

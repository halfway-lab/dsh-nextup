#!/usr/bin/env node
/**
 * v0.7 real-data observation report.
 *
 * Applies the fixed observation window and thresholds documented in
 * docs/v0.7-real-data-observation.md, using the same summary + unbacked
 * diagnosis as verify:exposure. Prints JSON; deterministic given the store.
 *
 * Usage:
 *   pnpm observe:nextup
 *   node scripts/observe-nextup.mjs [--window id|alias] [--snapshot path] [--since ISO] [--until ISO] [--out file]
 *       [--feedback-dir path] [--exposure-dir path] [--sessions-dir path]
 */
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeNextUpFeedback } from '../src/feedback.ts'
import { diagnoseUnbackedAccepted } from '../src/exposure.ts'
import { loadFeedbackDirectory, loadExposureDirectory } from './summarize-nextup-feedback.mjs'
import { readStoredSuggestions } from './backfill-nextup-exposures.mjs'

/** Pre-registered window presets and decision rules; mirrored in docs/v0.7-real-data-observation.md. */
export const OBSERVATION_WINDOWS = Object.freeze({
  'v0.7-utc-day-2026-12-16': Object.freeze({
    id: 'v0.7-utc-day-2026-12-16',
    start: '2026-12-16T00:00:00.000Z',
    end: '2026-12-17T00:00:00.000Z',
    label: 'UTC day 2026-12-16 conflict window (includes c65/b205 legacy accepted; blocked by coverage)',
    profile: 'conflict',
  }),
  'v0.7-post-legacy-2026-12-17': Object.freeze({
    id: 'v0.7-post-legacy-2026-12-17',
    start: '2026-12-16T15:20:31.174Z',
    end: '2026-12-17T05:25:00.000Z',
    label: 'post-legacy follow-up window (clean control; starts after the last overwritten legacy accepted)',
    profile: 'non-conflict',
  }),
})
export const OBSERVATION_WINDOW_ALIASES = Object.freeze({
  '2026-12-16': 'v0.7-utc-day-2026-12-16',
  '2026-12-17': 'v0.7-post-legacy-2026-12-17',
  'next': 'v0.7-post-legacy-2026-12-17',
  'post-legacy': 'v0.7-post-legacy-2026-12-17',
  conflict: 'v0.7-utc-day-2026-12-16',
  clean: 'v0.7-post-legacy-2026-12-17',
})
export const DEFAULT_WINDOW_ID = 'v0.7-post-legacy-2026-12-17'
export const OBSERVATION_PROTOCOL = Object.freeze({
  id: 'v0.7-real-data-observation-v2',
  window: OBSERVATION_WINDOWS[DEFAULT_WINDOW_ID],
  representativeness: Object.freeze({
    minSelectableExposures: 50,
    minAccepted: 20,
    minExposureSessions: 5,
    maxTopSessionExposureShare: 0.5,
    minExposureCategories: 3,
    minExposureGroups: 20,
    minAcceptedCoverage: 0.95,
  }),
  visibility: Object.freeze({
    minDisplayAckShare: 0.95,
    minExposureBeforeFeedbackShare: 0.95,
  }),
  ranking: Object.freeze({ minTopExposed: 20, minOtherExposed: 20 }),
})

function optionValue(args, name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

/** Resolve --window (preset id or alias), --since/--until (custom), or the default preset. */
export function resolveObservationWindow(args) {
  const requested = optionValue(args, '--window', undefined)
  if (requested !== undefined) {
    if (args.includes('--since') || args.includes('--until') || args.includes('--window-start') || args.includes('--window-end')) {
      throw new Error('use either --window or --since/--until, not both')
    }
    const id = OBSERVATION_WINDOW_ALIASES[requested] ?? requested
    const preset = OBSERVATION_WINDOWS[id]
    if (preset === undefined) throw new Error('unknown --window ' + requested + '; known: ' + Object.keys(OBSERVATION_WINDOWS).join(', '))
    return preset
  }
  const since = optionValue(args, '--since', optionValue(args, '--window-start', OBSERVATION_PROTOCOL.window.start))
  const until = optionValue(args, '--until', optionValue(args, '--window-end', OBSERVATION_PROTOCOL.window.end))
  if (since === OBSERVATION_PROTOCOL.window.start && until === OBSERVATION_PROTOCOL.window.end) return OBSERVATION_PROTOCOL.window
  return { id: 'custom-window', start: since, end: until, label: 'custom exploratory window' }
}

function exposureKey(record) {
  return JSON.stringify([record.sessionId, record.turn, record.baseSeq, record.candidateIndex])
}

function rate(successes, total) {
  return total > 0 ? successes / total : null
}

function wilsonInterval(successes, total, z = 1.96) {
  if (!(total > 0)) return null
  const p = successes / total
  const denominator = 1 + (z * z) / total
  const centre = (p + (z * z) / (2 * total)) / denominator
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator
  return [Math.max(0, centre - half), Math.min(1, centre + half)]
}

/**
 * Derive the safety claim level from the report. This is deliberately
 * independent of the displayAck blocker string: deleting that blocker from an
 * otherwise-unverified report must never upgrade the claim; it becomes an
 * invalid-blocker-set instead.
 */
export function evaluateObservationClaim(report) {
  const hasDisplayAckBlocker = Array.isArray(report.blockers) && report.blockers.includes('displayAck')
  const unverified = report.visibility?.status === 'unverified'
  const blockerConsistent = hasDisplayAckBlocker === unverified
  if (!blockerConsistent) {
    return {
      level: 'invalid-blocker-set', blockerConsistent: false,
      seenConfirmedClaimSupported: false, causalClaimSupported: false,
      reason: unverified
        ? 'visibility is unverified but displayAck is missing from blockers: counterfactual blocker deletion is a downgrade, not an upgrade'
        : 'visibility is not unverified but displayAck remains in blockers',
    }
  }
  const nonDisplayBlockers = (report.blockers ?? []).filter(blocker => blocker !== 'displayAck')
  if (nonDisplayBlockers.length > 0) {
    return {
      level: 'descriptive-only', blockerConsistent: true, seenConfirmedClaimSupported: false,
      causalClaimSupported: false, reason: 'non-display blockers: ' + nonDisplayBlockers.join(', '),
    }
  }
  if (report.representativeness?.status !== 'representative-of-logged-pool' || report.attribution?.conclusionBlocked) {
    return {
      level: 'descriptive-only', blockerConsistent: true, seenConfirmedClaimSupported: false,
      causalClaimSupported: false, reason: 'representativeness or attribution conclusion is blocked',
    }
  }
  if (!report.ranking?.eligible) {
    return {
      level: 'descriptive-only', blockerConsistent: true, seenConfirmedClaimSupported: false,
      causalClaimSupported: false, reason: 'ranking comparison is not eligible',
    }
  }
  return {
    level: unverified ? 'persisted-exposure-association-only' : 'seen-exposure-association-only',
    blockerConsistent: true, seenConfirmedClaimSupported: !unverified, causalClaimSupported: false,
    reason: unverified
      ? 'displayAck is missing: only the persisted-exposure association can be stated'
      : 'displayAck is present: seen-exposure association only; causal claim still requires randomized holdout',
  }
}

function newcombeDifference(top, topN, rest, restN, z = 1.96) {
  if (topN === 0 || restN === 0) return null
  const p1 = top / topN
  const p2 = rest / restN
  const i1 = wilsonInterval(top, topN, z)
  const i2 = wilsonInterval(rest, restN, z)
  const delta = p1 - p2
  return {
    difference: delta,
    ci95: [
      delta - Math.sqrt((p1 - i1[0]) ** 2 + (i2[1] - p2) ** 2),
      delta + Math.sqrt((i1[1] - p1) ** 2 + (p2 - i2[0]) ** 2),
    ],
  }
}

function check(id, pass, actual, rule) {
  return { id, pass, actual, rule }
}

/**
 * Build the observation report from already-loaded records. Pure.
 */
export function buildObservationReport({ feedbackRecords, exposureRecords, storedSuggestions, now = Date.now(), windowStart, windowEnd, windowId }) {
  const startMs = Date.parse(windowStart ?? OBSERVATION_PROTOCOL.window.start)
  const endMs = Date.parse(windowEnd ?? OBSERVATION_PROTOCOL.window.end)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) throw new Error('invalid observation window')
  const inWindow = record => typeof record.createdAt === 'number' && record.createdAt >= startMs && record.createdAt < endMs
  const feedback = feedbackRecords.filter(inWindow)
  const exposures = exposureRecords.filter(inWindow)
  const summary = summarizeNextUpFeedback(feedback, exposures)
  const exposure = summary.exposure
  const diagnosis = diagnoseUnbackedAccepted(feedback, exposures, storedSuggestions)
  const allTimeDiagnosis = diagnoseUnbackedAccepted(feedbackRecords, exposureRecords, storedSuggestions)
  const overwrittenEntries = allTimeDiagnosis.entries.filter(entry => entry.cause === 'overwritten')
  const overwrittenBySession = new Map()
  for (const entry of overwrittenEntries) {
    const list = overwrittenBySession.get(entry.sessionId) ?? []
    list.push({ turn: entry.turn, baseSeq: entry.baseSeq, candidateIndex: entry.candidateIndex })
    overwrittenBySession.set(entry.sessionId, list)
  }
  const overwrittenBySessionReport = [...overwrittenBySession.entries()]
    .map(([sessionId, entries]) => ({ sessionId, count: entries.length, turns: entries.map(entry => entry.turn).sort((a, b) => a - b) }))
    .sort((left, right) => right.count - left.count)
  const selectable = exposures.filter(row => row.selectable)

  const exposureBySession = new Map()
  const categorySet = new Set()
  for (const row of selectable) {
    exposureBySession.set(row.sessionId, (exposureBySession.get(row.sessionId) ?? 0) + 1)
    categorySet.add(row.category ?? 'followup')
  }
  const sessionCounts = [...exposureBySession.values()]
  const topSessionExposures = sessionCounts.length > 0 ? Math.max(...sessionCounts) : 0
  const sessionsWithExposure = sessionCounts.length
  const sessionsWithFeedback = new Set(feedback.map(row => row.sessionId)).size
  const topSessionShare = selectable.length > 0 ? topSessionExposures / selectable.length : null
  const acceptedCoverage = exposure.acceptedSignals > 0 ? exposure.accepted / exposure.acceptedSignals : null

  const attributionByCause = diagnosis.byCause
  const triggerDetails = []
  if (attributionByCause.recoverable > 0) triggerDetails.push({ code: 'recoverable', count: attributionByCause.recoverable, action: 'run backfill-nextup-exposures.mjs' })
  if (attributionByCause.other > 0) triggerDetails.push({ code: 'other', count: attributionByCause.other, action: 'investigate unattributed accepted source' })
  if (attributionByCause['missing-suggestion-record'] > 0) triggerDetails.push({ code: 'missing-suggestion-record', count: attributionByCause['missing-suggestion-record'], action: 'audit missing stored suggestion records; block conclusions' })
  if (attributionByCause['candidate-not-found'] > 0) triggerDetails.push({ code: 'candidate-not-found', count: attributionByCause['candidate-not-found'], action: 'audit stored suggestion integrity; block conclusions' })

  const accounted = exposure.accepted + exposure.legacyAccepted === exposure.acceptedSignals
    && exposure.legacyAccepted === exposure.unbackedAccepted
  const windowClosed = now >= endMs

  const checks = [
    check('window-closed', windowClosed, new Date(now).toISOString(), 'now >= window.end'),
    check('attribution-accounted', accounted, accounted, 'accepted + legacyAccepted === acceptedSignals and legacyAccepted === unbackedAccepted'),
    check('attribution-triggers-empty', triggerDetails.length === 0, triggerDetails.map(item => item.code), 'no recoverable / other / missing-suggestion-record / candidate-not-found cause'),
    check('accepted-coverage', acceptedCoverage !== null && acceptedCoverage >= OBSERVATION_PROTOCOL.representativeness.minAcceptedCoverage && exposure.unbackedAccepted === 0, { acceptedCoverage, unbackedAccepted: exposure.unbackedAccepted }, 'accepted / acceptedSignals >= ' + OBSERVATION_PROTOCOL.representativeness.minAcceptedCoverage + ' and unbackedAccepted === 0'),
    check('sample-selectable-exposures', exposure.exposed >= OBSERVATION_PROTOCOL.representativeness.minSelectableExposures, exposure.exposed, '>= ' + OBSERVATION_PROTOCOL.representativeness.minSelectableExposures),
    check('sample-accepted', exposure.accepted >= OBSERVATION_PROTOCOL.representativeness.minAccepted, exposure.accepted, '>= ' + OBSERVATION_PROTOCOL.representativeness.minAccepted),
    check('session-coverage', sessionsWithExposure >= OBSERVATION_PROTOCOL.representativeness.minExposureSessions, sessionsWithExposure, '>= ' + OBSERVATION_PROTOCOL.representativeness.minExposureSessions),
    check('session-concentration', topSessionShare !== null && topSessionShare <= OBSERVATION_PROTOCOL.representativeness.maxTopSessionExposureShare, topSessionShare, 'top session share <= ' + OBSERVATION_PROTOCOL.representativeness.maxTopSessionExposureShare),
    check('category-diversity', categorySet.size >= OBSERVATION_PROTOCOL.representativeness.minExposureCategories, categorySet.size, '>= ' + OBSERVATION_PROTOCOL.representativeness.minExposureCategories),
    check('group-coverage', exposure.exposedSuggestionGroups >= OBSERVATION_PROTOCOL.representativeness.minExposureGroups, exposure.exposedSuggestionGroups, '>= ' + OBSERVATION_PROTOCOL.representativeness.minExposureGroups),
  ]
  const representativenessBlockers = checks.filter(entry => !entry.pass).map(entry => entry.id)
  const representative = representativenessBlockers.length === 0

  const exposureMap = new Map(selectable.map(row => [exposureKey(row), row]))
  const acceptedFeedbackRows = feedback.filter(row => row.signal === 'accepted')
  const acceptedFeedback = acceptedFeedbackRows.filter(row => row.candidateIndex !== null && exposureMap.has(exposureKey(row)))
  const exposureBeforeFeedbackCount = acceptedFeedback.filter(row => exposureMap.get(exposureKey(row)).createdAt <= row.createdAt).length
  const exposureBeforeFeedbackShare = rate(exposureBeforeFeedbackCount, acceptedFeedbackRows.length)
  const exposureBeforeFeedbackPass = exposureBeforeFeedbackShare !== null && exposureBeforeFeedbackShare >= OBSERVATION_PROTOCOL.visibility.minExposureBeforeFeedbackShare
  const hasDisplayAckField = exposures.some(row => 'shownAt' in row || 'displayedAt' in row || 'displayAck' in row)
  const visibilityStatus = hasDisplayAckField
    ? (exposureBeforeFeedbackPass ? 'display-ack-present' : 'unverified')
    : 'unverified'

  const acceptedKeys = new Set(feedback.filter(row => row.signal === 'accepted' && row.candidateIndex !== null).map(exposureKey))
  const top1 = selectable.filter(row => row.candidateIndex === 0)
  const other = selectable.filter(row => row.candidateIndex !== 0)
  const top1Accepted = top1.filter(row => acceptedKeys.has(exposureKey(row))).length
  const otherAccepted = other.filter(row => acceptedKeys.has(exposureKey(row))).length
  const top1Rate = rate(top1Accepted, top1.length)
  const otherRate = rate(otherAccepted, other.length)
  const difference = top1Rate !== null && otherRate !== null ? newcombeDifference(top1Accepted, top1.length, otherAccepted, other.length) : null
  const rankingEligible = representative && triggerDetails.length === 0
    && top1.length >= OBSERVATION_PROTOCOL.ranking.minTopExposed && other.length >= OBSERVATION_PROTOCOL.ranking.minOtherExposed
  let rankingAssessment = 'not-evaluable'
  if (rankingEligible) {
    if (difference !== null && difference.ci95[0] > 0) rankingAssessment = 'positive-association-only'
    else if (difference !== null && difference.ci95[1] < 0) rankingAssessment = 'negative-association-only'
    else rankingAssessment = 'no-detected-association'
  }

  const displayAckBlocker = visibilityStatus === 'unverified' ? ['displayAck'] : []
  const exposureBlocker = exposureBeforeFeedbackPass ? [] : ['exposure']
  const blockers = [...representativenessBlockers, ...triggerDetails.map(trigger => trigger.code), ...exposureBlocker, ...displayAckBlocker]
  const knownLimits = [
    {
      id: 'overwrittenLegacyAccepted',
      allTimeCount: overwrittenEntries.length,
      bySession: overwrittenBySessionReport,
      inAcceptedRate: false,
      note: 'Known legacy ceiling: overwritten suggestion records cannot be recovered and remain excluded from acceptedRate; detail is all-time and grouped by session/turn.',
    },
    {
      id: 'displayAck',
      status: visibilityStatus,
      supported: hasDisplayAckField,
      share: exposureBeforeFeedbackShare,
      threshold: OBSERVATION_PROTOCOL.visibility.minDisplayAckShare,
      note: 'Known ceiling: no display-ack field exists yet; exposure means persisted candidate, not verified seen.',
    },
  ]

  const report = {
    kind: 'nextup-real-data-observation',
    protocolId: OBSERVATION_PROTOCOL.id,
    generatedAt: new Date(now).toISOString(),
    window: {
      id: windowId ?? OBSERVATION_PROTOCOL.window.id,
      label: OBSERVATION_WINDOWS[windowId ?? OBSERVATION_PROTOCOL.window.id]?.label ?? 'custom exploratory window',
      formal: (windowId ?? OBSERVATION_PROTOCOL.window.id) === DEFAULT_WINDOW_ID,
      profile: OBSERVATION_WINDOWS[windowId ?? OBSERVATION_PROTOCOL.window.id]?.profile ?? 'custom',
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      durationHours: (endMs - startMs) / 3600000,
      closed: windowClosed,
      timeField: 'createdAt',
      included: { feedback: feedback.length, exposureRows: exposures.length, selectableExposures: selectable.length },
      excluded: { feedback: feedbackRecords.length - feedback.length, exposureRows: exposureRecords.length - exposures.length },
    },
    counts: {
      feedbackRows: feedback.length,
      acceptedSignals: summary.bySignal.accepted,
      dismissedSignals: summary.bySignal.dismissed,
      worthItVotes: summary.bySignal.worth_it,
      notWorthItVotes: summary.bySignal.not_worth_it,
      exposureRows: exposures.length,
      selectableExposures: selectable.length,
      exposureGroups: exposure.exposedSuggestionGroups,
      sessionsWithExposure,
      sessionsWithFeedback,
    },
    acceptedExposed: {
      accepted: exposure.accepted,
      exposed: exposure.exposed,
      acceptedRate: exposure.acceptedRate,
      wilson95: wilsonInterval(exposure.accepted, exposure.exposed),
      acceptedSignals: exposure.acceptedSignals,
      legacyAccepted: exposure.legacyAccepted,
      unbackedAccepted: exposure.unbackedAccepted,
      acceptedCoverage,
      label: 'persisted-exposure accepted rate (not a seen or causal rate)',
    },
    blockers,
    knownLimits,
    representativeness: {
      status: representative ? 'representative-of-logged-pool' : 'not-representative',
      scope: 'logged candidate pool in this window only; not a probability sample of users',
      checks,
      blockers: representativenessBlockers,
    },
    attribution: {
      byCause: attributionByCause,
      triggers: triggerDetails,
      conclusionBlocked: triggerDetails.length > 0 || !accounted,
    },
    visibility: {
      status: visibilityStatus,
      reason: hasDisplayAckField ? 'display-ack-field present but share not met' : 'no display-ack field exists in ExposureRecord; exposure means generated and persisted, not proven seen',
      displayAckSupported: hasDisplayAckField,
      exposureBeforeFeedback: {
        acceptedFeedbackRows: acceptedFeedbackRows.length,
        matchedAcceptedFeedbackRows: acceptedFeedback.length,
        exposureCreatedOnOrBeforeFeedback: exposureBeforeFeedbackCount,
        share: exposureBeforeFeedbackShare,
        threshold: OBSERVATION_PROTOCOL.visibility.minExposureBeforeFeedbackShare,
        pass: exposureBeforeFeedbackPass,
      },
      conclusion: 'Do not call this seen-acceptance; it is persisted-exposure acceptance only.',
    },
    ranking: {
      eligible: rankingEligible,
      status: rankingAssessment,
      top1: { exposed: top1.length, accepted: top1Accepted, acceptedRate: top1Rate },
      other: { exposed: other.length, accepted: otherAccepted, acceptedRate: otherRate },
      difference: difference?.difference ?? null,
      differenceCi95: difference?.ci95 ?? null,
      ciMethod: 'Newcombe-Wilson 95%',
      causalClaimSupported: false,
      conclusion: rankingEligible
        ? (rankingAssessment === 'positive-association-only'
          ? 'observational association only; a randomized holdout is required before claiming ranking improvement'
          : 'no ranking improvement conclusion')
        : 'not evaluable: representativeness or attribution preconditions are not met',
    },
  }
  return { ...report, claim: evaluateObservationClaim(report) }
}

/** Load an archived real-data snapshot (kind: nextup-observation-snapshot). */
export async function readObservationSnapshot(path) {
  const raw = JSON.parse(await readFile(path, 'utf8'))
  if (raw.kind !== 'nextup-observation-snapshot' || raw.version !== 1) throw new Error('invalid observation snapshot: ' + path)
  if (!Array.isArray(raw.feedbackRecords) || !Array.isArray(raw.exposureRecords) || !Array.isArray(raw.storedSuggestions)) throw new Error('invalid observation snapshot arrays')
  const storedSuggestions = new Map(raw.storedSuggestions.map(entry => [entry.sessionId, entry.record]))
  const digest = createHash('sha256').update(JSON.stringify({ feedbackRecords: raw.feedbackRecords, exposureRecords: raw.exposureRecords, storedSuggestions: raw.storedSuggestions })).digest('hex')
  if (raw.contentSha256 !== undefined && raw.contentSha256 !== digest) throw new Error('observation snapshot contentSha256 mismatch')
  return { ...raw, storedSuggestions, contentSha256: digest }
}

/** Load the local store, apply the observation window, and build the report. */
export async function loadObservationReport(options) {
  const feedback = await loadFeedbackDirectory(options.feedbackDirectory)
  const exposures = await loadExposureDirectory(options.exposureDirectory)
  const stored = await readStoredSuggestions(options.sessionsDirectory)
  return buildObservationReport({
    feedbackRecords: feedback.records,
    exposureRecords: exposures.records,
    storedSuggestions: stored,
    now: options.now,
    windowStart: options.windowStart,
    windowEnd: options.windowEnd,
    windowId: options.windowId,
  })
}

async function main() {
  const args = process.argv.slice(2)
  const dshHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  const root = join(dshHome, 'storages', 'nextup')
  const window = resolveObservationWindow(args)
  const snapshotPath = optionValue(args, '--snapshot', undefined)
  let report
  if (snapshotPath !== undefined) {
    const snapshot = await readObservationSnapshot(resolve(snapshotPath))
    const now = Date.parse(snapshot.capturedAt)
    report = buildObservationReport({
      feedbackRecords: snapshot.feedbackRecords, exposureRecords: snapshot.exposureRecords, storedSuggestions: snapshot.storedSuggestions,
      now: Number.isFinite(now) ? now : Date.now(), windowStart: window.start, windowEnd: window.end, windowId: window.id,
    })
    report = { ...report, snapshot: { capturedAt: snapshot.capturedAt, contentSha256: snapshot.contentSha256, counts: snapshot.counts } }
  } else {
    report = await loadObservationReport({
      feedbackDirectory: resolve(optionValue(args, '--feedback-dir', join(root, 'feedback'))),
      exposureDirectory: resolve(optionValue(args, '--exposure-dir', join(root, 'exposure'))),
      sessionsDirectory: resolve(optionValue(args, '--sessions-dir', join(root, 'sessions'))),
      now: Date.now(), windowStart: window.start, windowEnd: window.end, windowId: window.id,
    })
  }
  report = { ...report, claim: evaluateObservationClaim(report) }
  const json = JSON.stringify(report, null, 2) + '\n'
  const out = optionValue(args, '--out', undefined)
  if (out !== undefined) await writeFile(resolve(out), json)
  process.stdout.write(json)
  process.stderr.write('observe:nextup: ' + report.acceptedExposed.accepted + '/' + report.acceptedExposed.exposed +
    ' (' + (report.acceptedExposed.acceptedRate === null ? 'n/a' : (report.acceptedExposed.acceptedRate * 100).toFixed(2) + '%') +
    '); representativeness=' + report.representativeness.status +
    '; visibility=' + report.visibility.status +
    '; ranking=' + report.ranking.status + '\n')
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main()
}

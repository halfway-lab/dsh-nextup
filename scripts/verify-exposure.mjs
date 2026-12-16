#!/usr/bin/env node
/**
 * Real-data exposure gate.
 *
 * Runs scripts/summarize-nextup-feedback.mjs against the local NextUp store and
 * checks that:
 *   - every accepted signal is either exposure-matched or explicitly classed as
 *     legacy (legacyAccepted === unbackedAccepted);
 *   - no accepted signal that could still be recovered by a backfill remains
 *     (recoverable > 0 means the backfill was not run);
 *   - no accepted signal is left unattributed (other > 0);
 *   - invalid rows are not silently skipped;
 *   - a non-empty exposure denominator gives a usable headline acceptedRate.
 *
 * A machine with no local NextUp feedback is a SKIP by default so this can run
 * inside pnpm check on CI too. Pass --require-data to make an empty store fail.
 *
 * Fixture mode: `node scripts/verify-exposure.mjs --fixture tests/fixtures/exposure-gate-snapshot.json`
 * replays the fixed positive snapshot and all declared negative fixtures. Each
 * negative fixture must fail for its named reason (recoverable / other /
 * missing legacyAccepted), proving CI runs the failure assertions without the
 * local store. A mutated/broken fixture makes this command exit 1.
 *
 * Usage: node scripts/verify-exposure.mjs [--feedback-dir path] [--exposure-dir path] [--sessions-dir path] [--require-data]
 *        node scripts/verify-exposure.mjs --fixture path
 */
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { diagnoseUnbackedAccepted } from '../src/exposure.ts'
import { loadExposureDirectory, loadFeedbackDirectory } from './summarize-nextup-feedback.mjs'
import { readStoredSuggestions } from './backfill-nextup-exposures.mjs'

export const LEGACY_CAUSES = ['overwritten', 'missing-suggestion-record', 'candidate-not-found']
const scriptsDirectory = dirname(fileURLToPath(import.meta.url))
const summarizeScript = join(scriptsDirectory, 'summarize-nextup-feedback.mjs')

function optionValue(args, name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

export function exposureGatePaths(args = process.argv.slice(2)) {
  const dshHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME : join(homedir(), '.dsh')
  const feedbackArg = optionValue(args, '--feedback-dir', optionValue(args, '--dir', join(dshHome, 'storages', 'nextup', 'feedback')))
  return {
    feedbackDirectory: resolve(feedbackArg),
    exposureDirectory: resolve(optionValue(args, '--exposure-dir', join(dshHome, 'storages', 'nextup', 'exposure'))),
    sessionsDirectory: resolve(optionValue(args, '--sessions-dir', join(dshHome, 'storages', 'nextup', 'sessions'))),
    requireData: args.includes('--require-data'),
  }
}

/**
 * Evaluate a parsed summarize-nextup-feedback report plus its diagnosis.
 * Pure so failure branches (no backfill / unattributed accepted) are unit tested.
 */
export function evaluateExposureGate({ report, diagnosis, requireData = false }) {
  const failures = []
  const failureCodes = []
  const fail = (code, message) => { failures.push(message); failureCodes.push(code) }
  const exposure = report?.summary?.exposure
  if (exposure === undefined || exposure === null) {
    return { ok: false, skipped: false, failures: ['summary.exposure is missing'], failureCodes: ['summary-exposure-missing'], details: null }
  }
  const hasData = (report.filesRead ?? 0) > 0 || (report.validRows ?? 0) > 0
  if (!hasData) {
    if (requireData) fail('no-data-required', 'no local NextUp feedback rows found (required by --require-data)')
    else return { ok: true, skipped: true, failures: [], failureCodes: [], details: null }
  }
  if ((report.invalidFiles ?? []).length > 0) fail('invalid-feedback-files', 'invalid feedback files: ' + report.invalidFiles.length)
  if ((report.invalidExposureFiles ?? []).length > 0) fail('invalid-exposure-files', 'invalid exposure files: ' + report.invalidExposureFiles.length)

  const numeric = ['acceptedSignals', 'accepted', 'exposed', 'unbackedAccepted']
  for (const key of numeric) {
    if (!Number.isInteger(exposure[key]) || exposure[key] < 0) fail('invalid-exposure-counts', 'summary.exposure.' + key + ' is not a non-negative integer')
  }
  if (!Number.isInteger(exposure.legacyAccepted) || exposure.legacyAccepted < 0) {
    fail('legacy-accepted-missing', 'summary.exposure.legacyAccepted is missing (accepted signals would be a silent gap)')
  } else if (exposure.legacyAccepted !== exposure.unbackedAccepted) {
    fail('legacy-accepted-mismatch', 'legacyAccepted (' + exposure.legacyAccepted + ') !== unbackedAccepted (' + exposure.unbackedAccepted + ')')
  }
  if (Number.isInteger(exposure.acceptedSignals) && Number.isInteger(exposure.accepted) && Number.isInteger(exposure.legacyAccepted)
    && exposure.accepted + exposure.legacyAccepted !== exposure.acceptedSignals) {
    fail('accepted-accounting-mismatch', 'accepted (' + exposure.accepted + ') + legacyAccepted (' + exposure.legacyAccepted + ') !== acceptedSignals (' + exposure.acceptedSignals + ')')
  }
  if ((report.validExposures ?? 0) === 0 && (exposure.acceptedSignals ?? 0) > 0) {
    fail('backfill-not-run', 'no exposure rows recorded while accepted feedback exists: exposure backfill was not run')
  }
  if ((exposure.exposed ?? 0) > 0 && exposure.acceptedRate === null) fail('accepted-rate-null', 'exposure.acceptedRate is null despite a positive exposed denominator')
  if ((exposure.exposed ?? 0) > 0 && exposure.overall?.acceptedRate === null) fail('overall-accepted-rate-null', 'exposure.overall.acceptedRate is null despite a positive exposed denominator')

  if (diagnosis === undefined || diagnosis === null) fail('diagnosis-missing', 'exposure diagnosis is missing')
  else {
    const byCause = diagnosis.byCause ?? {}
    const legacyClassified = LEGACY_CAUSES.reduce((sum, cause) => sum + (byCause[cause] ?? 0), 0)
    if (diagnosis.unbackedAccepted !== exposure.unbackedAccepted) fail('diagnosis-unbacked-mismatch', 'diagnosis unbacked count differs from summary unbackedAccepted')
    if (diagnosis.acceptedSignals !== exposure.acceptedSignals) fail('diagnosis-accepted-signals-mismatch', 'diagnosis acceptedSignals differs from summary acceptedSignals')
    if (diagnosis.matchedAccepted !== exposure.accepted) fail('diagnosis-matched-mismatch', 'diagnosis matchedAccepted differs from summary accepted')
    if (Number.isInteger(exposure.legacyAccepted) && legacyClassified !== exposure.legacyAccepted) fail('legacy-sources-unmapped', 'unbacked accepted sources do not all map to explicit legacy causes (' + legacyClassified + ' of ' + exposure.legacyAccepted + ')')
    if ((byCause.recoverable ?? 0) > 0) fail('recoverable', byCause.recoverable + ' accepted feedback row(s) are still recoverable from a stored suggestion: run backfill-nextup-exposures.mjs')
    if ((byCause.other ?? 0) > 0) fail('other', byCause.other + ' accepted feedback row(s) have an unattributed source (cause=other)')
  }

  const details = {
    acceptedSignals: exposure.acceptedSignals,
    accepted: exposure.accepted,
    exposed: exposure.exposed,
    acceptedRate: exposure.acceptedRate,
    overallAcceptedRate: exposure.overall?.acceptedRate ?? null,
    legacyAccepted: exposure.legacyAccepted,
    unbackedAccepted: exposure.unbackedAccepted,
    legacyByCause: diagnosis === undefined || diagnosis === null ? null : Object.fromEntries(LEGACY_CAUSES.map(cause => [cause, diagnosis.byCause[cause] ?? 0])),
    recoverable: diagnosis?.byCause?.recoverable ?? null,
    unattributed: diagnosis?.byCause?.other ?? null,
  }
  return { ok: failures.length === 0, skipped: false, failures, failureCodes, details }
}
/**
 * Evaluate a frozen gate snapshot plus its negative fixtures.
 * The positive report must pass; every negative report must fail and include
 * its expectedFailure text, so CI exercises both sides without the live store.
 */
export function evaluateExposureFixtureSnapshot(snapshot) {
  const failures = []
  const results = []
  const positive = evaluateExposureGate({ report: snapshot.report, diagnosis: snapshot.diagnosis })
  if (!positive.ok) failures.push(...positive.failures.map(failure => 'positive snapshot: ' + failure))
  results.push({ name: 'positive', expectation: 'pass', ok: positive.ok, failures: positive.failures })

  const negativeFixtures = Array.isArray(snapshot.negativeFixtures) ? snapshot.negativeFixtures : []
  if (negativeFixtures.length === 0) failures.push('snapshot declares no negativeFixtures')
  for (const fixture of negativeFixtures) {
    const evaluation = evaluateExposureGate({ report: fixture.report, diagnosis: fixture.diagnosis })
    const text = evaluation.failures.join('\n')
    const expected = fixture.expectedFailure
    let matched = !evaluation.ok
    if (evaluation.ok) failures.push('negative fixture ' + fixture.name + ': unexpectedly passed')
    else if (typeof expected === 'string' && expected !== '' && !text.includes(expected)) {
      matched = false
      failures.push('negative fixture ' + fixture.name + ': failed without expected reason "' + expected + '"; got: ' + text.replaceAll('\n', ' | '))
    }
    results.push({
      name: fixture.name, expectation: 'fail', expectedFailure: expected,
      matched, failures: evaluation.failures, attribution: {
        recoverable: evaluation.details?.recoverable ?? null,
        unattributed: evaluation.details?.unattributed ?? null,
        legacyAccepted: evaluation.details?.legacyAccepted ?? null,
      },
    })
  }
  return { ok: failures.length === 0, failures, results }
}


/** Execute the documented summarize script, diagnose unbacked sources, and evaluate the gate. */
export async function verifyExposureData(options) {
  const { feedbackDirectory, exposureDirectory, sessionsDirectory } = options
  const run = spawnSync(process.execPath, [summarizeScript, '--dir', feedbackDirectory, '--exposure-dir', exposureDirectory], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  })
  if (run.status !== 0) throw new Error('summarize-nextup-feedback.mjs exited ' + run.status + ': ' + (run.stderr ?? '').trim())
  let report
  try { report = JSON.parse(run.stdout) } catch (error) { throw new Error('summarize-nextup-feedback.mjs did not return JSON: ' + String(error)) }
  const feedback = await loadFeedbackDirectory(feedbackDirectory)
  const exposure = await loadExposureDirectory(exposureDirectory)
  const storedSuggestions = await readStoredSuggestions(sessionsDirectory)
  const diagnosis = diagnoseUnbackedAccepted(feedback.records, exposure.records, storedSuggestions)
  return { report, diagnosis, evaluation: evaluateExposureGate({ report, diagnosis, requireData: Boolean(options.requireData) }) }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const fixturePath = optionValue(args, '--fixture', undefined)
  if (fixturePath !== undefined) {
    const snapshot = JSON.parse(await readFile(resolve(fixturePath), 'utf8'))
    const evaluation = evaluateExposureFixtureSnapshot(snapshot)
    process.stdout.write(JSON.stringify({
      kind: 'nextup-exposure-gate-fixture',
      status: evaluation.ok ? 'pass' : 'fail',
      fixturePath: resolve(fixturePath),
      ...evaluation,
    }, null, 2) + '\n')
    if (!evaluation.ok) {
      process.stderr.write('verify:exposure: FIXTURE FAIL\n')
      for (const failure of evaluation.failures) process.stderr.write('  - ' + failure + '\n')
      process.exitCode = 1
    } else {
      process.stderr.write('verify:exposure: FIXTURE PASS — positive snapshot passes; ' + (evaluation.results.length - 1) + ' negative fixtures fail with their named attribution reasons\n')
      for (const result of evaluation.results.slice(1)) {
        const named = result.failures.find(failure => typeof result.expectedFailure === 'string' && failure.includes(result.expectedFailure)) ?? result.failures[0]
        process.stderr.write('  - ' + result.name + ': ' + named + '\n')
      }
    }
  } else {
    const paths = exposureGatePaths()
    const { report, diagnosis, evaluation } = await verifyExposureData(paths)
    const output = {
      kind: 'nextup-exposure-gate',
      status: evaluation.skipped ? 'skip' : evaluation.ok ? 'pass' : 'fail',
      feedbackDirectory: paths.feedbackDirectory,
      exposureDirectory: paths.exposureDirectory,
      sessionsDirectory: paths.sessionsDirectory,
      ...evaluation,
    }
    process.stdout.write(JSON.stringify(output, null, 2) + '\n')
    if (evaluation.skipped) process.stderr.write('verify:exposure: SKIP — no local NextUp feedback at ' + paths.feedbackDirectory + '\n')
    else if (!evaluation.ok) {
      process.stderr.write('verify:exposure: FAIL\n')
      for (const failure of evaluation.failures) process.stderr.write('  - ' + failure + '\n')
      process.exitCode = 1
    } else {
      const d = evaluation.details
      process.stderr.write('verify:exposure: PASS — accepted ' + d.accepted + '/' + d.exposed + ' (' + (d.acceptedRate * 100).toFixed(2) + '%), legacyAccepted ' + d.legacyAccepted + ' [' + LEGACY_CAUSES.map(cause => cause + ' ' + d.legacyByCause[cause]).join(', ') + ']\n')
    }
  }
}

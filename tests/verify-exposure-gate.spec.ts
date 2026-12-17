import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NextUpFeedbackRecord, NextUpStorageRecord } from '../src/domain.ts'
import { buildExposureRecords, diagnoseUnbackedAccepted } from '../src/exposure.ts'
import { summarizeNextUpFeedback } from '../src/feedback.ts'
import { evaluateExposureGate, evaluateExposureFixtureSnapshot, LEGACY_CAUSES, verifyExposureData } from '../scripts/verify-exposure.mjs'

const STORED: NextUpStorageRecord = {
  version: 2, turn: 2, baseSeq: 20, acceptKey: 'Tab',
  suggestions: [
    { text: 'highest leverage', truncated: false, kind: 'proactive', category: 'correctness', leverage: 90 },
    { text: 'follow up', truncated: false, kind: 'followup' },
  ],
}

function accepted(turn: number, baseSeq: number, candidateIndex = 0, sessionId = 's-gate'): NextUpFeedbackRecord {
  return {
    version: 1, sessionId, turn, baseSeq, signal: 'accepted', candidateIndex,
    candidateText: 'highest leverage', kind: 'proactive', category: 'correctness', leverage: 90, createdAt: turn,
  }
}

async function writeStore(root: string, options: { sessions?: NextUpStorageRecord[], feedback: NextUpFeedbackRecord[], exposures?: ReturnType<typeof buildExposureRecords> }) {
  const nextup = join(root, 'storages', 'nextup')
  await mkdir(join(nextup, 'feedback'), { recursive: true })
  await mkdir(join(nextup, 'sessions'), { recursive: true })
  if (options.exposures !== undefined) await mkdir(join(nextup, 'exposure'), { recursive: true })
  await writeFile(join(nextup, 'sessions', 's-gate.json'), JSON.stringify({ version: 1, record: options.sessions?.[0] ?? STORED }))
  for (let i = 0; i < options.feedback.length; i += 1) {
    await writeFile(join(nextup, 'feedback', 'f' + i + '.json'), JSON.stringify({ version: 1, record: options.feedback[i] }))
  }
  for (let i = 0; i < (options.exposures ?? []).length; i += 1) {
    await writeFile(join(nextup, 'exposure', 'e' + i + '.json'), JSON.stringify({ version: 1, record: options.exposures![i] }))
  }
  return {
    feedbackDirectory: join(nextup, 'feedback'),
    exposureDirectory: join(nextup, 'exposure'),
    sessionsDirectory: join(nextup, 'sessions'),
  }
}

describe('verify:exposure real-data gate', () => {
  it('declares and validates three negative fixtures with named attribution reasons', () => {
    const snapshot = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/exposure-gate-snapshot.json', import.meta.url)), 'utf8'))
    expect(snapshot.negativeFixtures.map((fixture: { name: string }) => fixture.name)).toEqual([
      'recoverable', 'other', 'legacyAccepted-missing',
    ])
    const suite = evaluateExposureFixtureSnapshot(snapshot)
    expect(suite.ok).toBe(true)
    expect(suite.results).toHaveLength(4)
    const result = (name: string) => suite.results.find((entry: { name: string }) => entry.name === name)!
    expect(result('recoverable').failures.join('\n')).toContain('still recoverable from a stored suggestion')
    expect(result('other').failures.join('\n')).toContain('unattributed source (cause=other)')
    expect(result('legacyAccepted-missing').failures.join('\n')).toContain('summary.exposure.legacyAccepted is missing')
  })

  it('fixture CLI exits 0 for the valid snapshot and 1 for a deliberately broken snapshot, printing the attribution reason', async () => {
    const script = fileURLToPath(new URL('../scripts/verify-exposure.mjs', import.meta.url))
    const snapshotPath = fileURLToPath(new URL('./fixtures/exposure-gate-snapshot.json', import.meta.url))
    const good = spawnSync(process.execPath, [script, '--fixture', snapshotPath], { encoding: 'utf8' })
    expect(good.status).toBe(0)
    expect(good.stderr).toContain('3 negative fixtures fail with their named attribution reasons')

    const root = await mkdtemp(join(tmpdir(), 'nextup-gate-broken-snapshot-'))
    try {
      const broken = JSON.parse(readFileSync(snapshotPath, 'utf8'))
      broken.diagnosis.byCause.other = 1
      broken.diagnosis.byCause.overwritten = 6
      const brokenPath = join(root, 'broken-snapshot.json')
      await writeFile(brokenPath, JSON.stringify(broken))
      const bad = spawnSync(process.execPath, [script, '--fixture', brokenPath], { encoding: 'utf8' })
      expect(bad.status).toBe(1)
      expect(bad.stderr).toContain('FIXTURE FAIL')
      expect(bad.stderr).toContain('unattributed source (cause=other)')
      expect(JSON.parse(bad.stdout).failures.join('\n')).toContain('unattributed source (cause=other)')
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('passes the fixed real-data snapshot with accepted > 0 and a non-null overall acceptedRate', () => {
    const snapshot = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/exposure-gate-snapshot.json', import.meta.url)), 'utf8'))
    const exposure = snapshot.report.summary.exposure
    expect(exposure.accepted).toBeGreaterThan(0)
    expect(exposure.acceptedRate).not.toBeNull()
    expect(exposure.overall.acceptedRate).not.toBeNull()
    expect(exposure.overall.acceptedRate).toBe(exposure.acceptedRate)
    const evaluation = evaluateExposureGate({ report: snapshot.report, diagnosis: snapshot.diagnosis })
    expect(evaluation.ok).toBe(true)
    expect(evaluation.failures).toEqual([])
    expect(evaluation.details).toMatchObject({
      acceptedSignals: 17, accepted: 10, exposed: 64, acceptedRate: 0.15625, overallAcceptedRate: 0.15625,
      legacyAccepted: 7, unbackedAccepted: 7,
      legacyByCause: { overwritten: 7, 'missing-suggestion-record': 0, 'candidate-not-found': 0 },
      recoverable: 0, unattributed: 0,
    })
    expect(snapshot.report.validRows).toBe(17)
    expect(snapshot.report.validExposures).toBe(64)
  })

  it('passes a backfilled snapshot when every unbacked accepted maps to a legacy cause', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nextup-gate-pass-'))
    try {
      const feedback = [
        accepted(2, 20),                    // matched to exposure
        accepted(1, 10),                    // overwritten by turn 2's stored record
        accepted(9, 90, 0, 's-missing'),    // no stored suggestion record
        accepted(2, 20, 99),                // same turn, candidate does not exist
      ]
      const exposures = buildExposureRecords('s-gate', STORED, 1000)
      const paths = await writeStore(root, { feedback, exposures })
      const result = await verifyExposureData(paths)
      expect(result.evaluation).toMatchObject({
        ok: true, skipped: false, failures: [],
        details: {
          acceptedSignals: 4, accepted: 1, exposed: 2, acceptedRate: 0.5, overallAcceptedRate: 0.5,
          legacyAccepted: 3, unbackedAccepted: 3,
          legacyByCause: { overwritten: 1, 'missing-suggestion-record': 1, 'candidate-not-found': 1 },
          recoverable: 0, unattributed: 0,
        },
      })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('fails when a recoverable accepted row has no exposure because backfill was not run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nextup-gate-unbackfilled-'))
    try {
      const paths = await writeStore(root, { feedback: [accepted(2, 20), accepted(1, 10)], exposures: [] })
      const result = await verifyExposureData(paths)
      expect(result.evaluation.ok).toBe(false)
      expect(result.evaluation.failures.join('\n')).toContain('backfill')
      expect(result.diagnosis.byCause.recoverable).toBe(1)
      expect(result.evaluation.details.recoverable).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('exits 1 when backfill is missing and exits 0 with a skip for an empty store', async () => {
    const script = fileURLToPath(new URL('../scripts/verify-exposure.mjs', import.meta.url))
    const root = await mkdtemp(join(tmpdir(), 'nextup-gate-cli-fail-'))
    const empty = await mkdtemp(join(tmpdir(), 'nextup-gate-cli-empty-'))
    try {
      const paths = await writeStore(root, { feedback: [accepted(2, 20)], exposures: [] })
      const failed = spawnSync(process.execPath, [
        script, '--feedback-dir', paths.feedbackDirectory, '--exposure-dir', paths.exposureDirectory, '--sessions-dir', paths.sessionsDirectory,
      ], { encoding: 'utf8' })
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('verify:exposure: FAIL')
      expect(failed.stderr).toContain('backfill')
      expect(JSON.parse(failed.stdout)).toMatchObject({ status: 'fail', ok: false })

      const skipped = spawnSync(process.execPath, [
        script, '--feedback-dir', join(empty, 'feedback'), '--exposure-dir', join(empty, 'exposure'), '--sessions-dir', join(empty, 'sessions'),
      ], { encoding: 'utf8' })
      expect(skipped.status).toBe(0)
      expect(JSON.parse(skipped.stdout)).toMatchObject({ status: 'skip', ok: true, skipped: true })
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(empty, { recursive: true, force: true })
    }
  })

  it('live CLI exits 1 with matching attribution for negative fixture data written to temp feedback/exposure dirs', async () => {
    const script = fileURLToPath(new URL('../scripts/verify-exposure.mjs', import.meta.url))
    const roots: string[] = []
    try {
      const unbackfilledRoot = await mkdtemp(join(tmpdir(), 'nextup-live-negative-recoverable-'))
      roots.push(unbackfilledRoot)
      const unbackfilled = await writeStore(unbackfilledRoot, { feedback: [accepted(2, 20)], exposures: [] })
      const unrecovered = spawnSync(process.execPath, [
        script, '--feedback-dir', unbackfilled.feedbackDirectory,
        '--exposure-dir', unbackfilled.exposureDirectory, '--sessions-dir', unbackfilled.sessionsDirectory,
      ], { encoding: 'utf8' })
      expect(unrecovered.status).toBe(1)
      expect(unrecovered.stderr).toContain('verify:exposure: FAIL')
      expect(unrecovered.stderr).toContain('1 accepted feedback row(s) are still recoverable from a stored suggestion')
      expect(JSON.parse(unrecovered.stdout)).toMatchObject({
        status: 'fail', ok: false, details: { recoverable: 1, unattributed: 0 },
      })

      const otherRoot = await mkdtemp(join(tmpdir(), 'nextup-live-negative-other-'))
      roots.push(otherRoot)
      const olderStored = { ...STORED, turn: 1, baseSeq: 5 }
      const other = await writeStore(otherRoot, {
        sessions: [olderStored], feedback: [accepted(2, 20)],
        exposures: buildExposureRecords('s-gate', olderStored, 1000),
      })
      const attributable = spawnSync(process.execPath, [
        script, '--feedback-dir', other.feedbackDirectory,
        '--exposure-dir', other.exposureDirectory, '--sessions-dir', other.sessionsDirectory,
      ], { encoding: 'utf8' })
      expect(attributable.status).toBe(1)
      expect(attributable.stderr).toContain('1 accepted feedback row(s) have an unattributed source (cause=other)')
      expect(JSON.parse(attributable.stdout)).toMatchObject({
        status: 'fail', ok: false, details: { recoverable: 0, unattributed: 1 },
      })
    } finally {
      for (const root of roots) await rm(root, { recursive: true, force: true })
    }
  })

  it('fails when a new unbacked accepted row has an unattributed source', () => {
    const stored = { ...STORED, turn: 1, baseSeq: 5 }
    const feedback = [accepted(2, 20)]
    const exposures = buildExposureRecords('s-gate', stored, 1000)
    const summary = summarizeNextUpFeedback(feedback, exposures)
    const diagnosis = diagnoseUnbackedAccepted(feedback, exposures, new Map([['s-gate', stored]]))
    const report = {
      filesRead: 1, validRows: 1, invalidFiles: [], validExposures: exposures.length, invalidExposureFiles: [], summary,
    }
    expect(diagnosis.byCause.other).toBe(1)
    const evaluation = evaluateExposureGate({ report, diagnosis })
    expect(evaluation.ok).toBe(false)
    expect(evaluation.failures.join('\n')).toContain('unattributed source')
  })

  it('fails when legacyAccepted disappears (silent gap) and skips an empty store unless data is required', () => {
    const feedback = [accepted(2, 20), accepted(1, 10)]
    const exposures = buildExposureRecords('s-gate', STORED, 1000)
    const summary = summarizeNextUpFeedback(feedback, exposures)
    const diagnosis = diagnoseUnbackedAccepted(feedback, exposures, new Map([['s-gate', STORED]]))
    const report = {
      filesRead: 2, validRows: 2, invalidFiles: [], validExposures: exposures.length, invalidExposureFiles: [], summary,
    }
    const missingLegacy = { ...summary, exposure: { ...summary.exposure, legacyAccepted: undefined } }
    const failed = evaluateExposureGate({ report: { ...report, summary: missingLegacy }, diagnosis })
    expect(failed.ok).toBe(false)
    expect(failed.failures.join('\n')).toContain('legacyAccepted is missing')
    expect(LEGACY_CAUSES).toEqual(['overwritten', 'missing-suggestion-record', 'candidate-not-found'])

    const empty = summarizeNextUpFeedback([], [])
    const emptyReport = { filesRead: 0, validRows: 0, invalidFiles: [], validExposures: 0, invalidExposureFiles: [], summary: empty }
    expect(evaluateExposureGate({ report: emptyReport, diagnosis: diagnoseUnbackedAccepted([], [], new Map()) })).toMatchObject({ ok: true, skipped: true })
    const required = evaluateExposureGate({ report: emptyReport, diagnosis: diagnoseUnbackedAccepted([], [], new Map()), requireData: true })
    expect(required.ok).toBe(false)
    expect(required.failures.join('\n')).toContain('--require-data')
  })
  it('verify:exposure:smoke exits 1 when a mutant wrapper has a syntax error instead of treating it as caught', () => {
    const script = fileURLToPath(new URL('../scripts/verify-exposure-smoke.mjs', import.meta.url))
    const run = spawnSync(process.execPath, [script], {
      encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, NEXTUP_EXPOSURE_SMOKE_INJECT_WRAPPER_SYNTAX_ERROR: '1' },
    })
    expect(run.status).toBe(1)
    const output = JSON.parse(run.stdout)
    expect(output).toMatchObject({ status: 'fail', ok: false, red: { ok: false } })
    expect(output.red.mutations).toHaveLength(2)
    for (const mutation of output.red.mutations) {
      expect(mutation.caught).toBe(false)
      expect(mutation.actualFailureCodes).toBeNull()
      expect(mutation.validationErrors.join('\n')).toContain('failureCodes array')
    }
    expect(run.stderr).toContain('verify:exposure:smoke: FAIL')
  })

})

import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { NextUpExposureRecord, NextUpFeedbackRecord, NextUpStorageRecord } from '../src/domain.ts'
import { buildObservationReport, DEFAULT_WINDOW_ID, OBSERVATION_PROTOCOL, OBSERVATION_WINDOWS, resolveObservationWindow } from '../scripts/observe-nextup.mjs'

const START_MS = Date.parse(OBSERVATION_PROTOCOL.window.start)
const END_MS = Date.parse(OBSERVATION_PROTOCOL.window.end)
const IN_WINDOW = START_MS + 1000

function exposure(sessionId: string, turn: number, baseSeq: number, candidateIndex: number, category: string, createdAt = IN_WINDOW): NextUpExposureRecord {
  return {
    version: 1, sessionId, turn, baseSeq, rank: candidateIndex, candidateIndex,
    candidateText: 'candidate ' + candidateIndex, kind: 'proactive', category, leverage: 90 - candidateIndex,
    selectable: true, createdAt,
  }
}

function accepted(sessionId: string, turn: number, baseSeq: number, candidateIndex: number, createdAt = IN_WINDOW + 1): NextUpFeedbackRecord {
  return {
    version: 1, sessionId, turn, baseSeq, signal: 'accepted', candidateIndex,
    candidateText: 'candidate ' + candidateIndex, kind: 'proactive', category: 'correctness', leverage: 90, createdAt,
  }
}

function representativeData() {
  const exposures: NextUpExposureRecord[] = []
  const feedback: NextUpFeedbackRecord[] = []
  const categories = ['correctness', 'tests', 'performance']
  for (let session = 0; session < 10; session += 1) {
    for (let turn = 1; turn <= 2; turn += 1) {
      const baseSeq = 1000 + session * 10 + turn
      for (let candidateIndex = 0; candidateIndex < 3; candidateIndex += 1) {
        exposures.push(exposure('s' + session, turn, baseSeq, candidateIndex, categories[(session * 2 + turn) % categories.length]))
      }
      feedback.push(accepted('s' + session, turn, baseSeq, 0))
    }
  }
  return { feedbackRecords: feedback, exposureRecords: exposures, storedSuggestions: new Map<string, NextUpStorageRecord>() }
}

describe('real-data observation protocol', () => {
  it('filters the default post-legacy window and passes a representative synthetic sample', () => {
    const data = representativeData()
    const report = buildObservationReport({ ...data, now: END_MS + 1000 })
    expect(report.window).toMatchObject({ id: DEFAULT_WINDOW_ID, closed: true, formal: true })
    expect(report.blockers).toEqual(['displayAck'])
    expect(report.knownLimits.map(entry => entry.id)).toEqual(['overwrittenLegacyAccepted', 'displayAck'])
    expect(report.acceptedExposed).toMatchObject({
      exposed: 60, accepted: 20, acceptedRate: 1 / 3, acceptedSignals: 20,
      legacyAccepted: 0, unbackedAccepted: 0, acceptedCoverage: 1,
    })
    expect(report.representativeness.status).toBe('representative-of-logged-pool')
    expect(report.representativeness.blockers).toEqual([])
    expect(report.attribution).toMatchObject({ triggers: [], conclusionBlocked: false })
    expect(report.visibility.status).toBe('unverified')
    expect(report.visibility.exposureBeforeFeedback.share).toBe(1)
    expect(report.ranking).toMatchObject({
      eligible: true, status: 'positive-association-only', causalClaimSupported: false,
      top1: { exposed: 20, accepted: 20, acceptedRate: 1 },
      other: { exposed: 40, accepted: 0, acceptedRate: 0 },
    })
    expect(report.ranking.differenceCi95[0]).toBeGreaterThan(0)
  })

  it('excludes records outside the fixed window and flags gaps in accepted coverage', () => {
    const data = representativeData()
    const outOfWindow = exposure('out', 1, 5, 0, 'correctness', END_MS + 10)
    const outsideFeedback = accepted('out', 1, 5, 0, END_MS + 20)
    const legacy1 = accepted('legacy-session', 3, 77, 0)
    const legacy2 = accepted('legacy-session', 4, 78, 0)
    const report = buildObservationReport({
      ...data, feedbackRecords: [...data.feedbackRecords, outsideFeedback, legacy1, legacy2], exposureRecords: [...data.exposureRecords, outOfWindow], now: END_MS + 1000,
    })
    expect(report.window.included.exposureRows).toBe(60)
    expect(report.window.excluded.exposureRows).toBe(1)
    expect(report.window.excluded.feedback).toBe(1)
    expect(report.acceptedExposed.acceptedSignals).toBe(22)
    expect(report.acceptedExposed.acceptedCoverage).toBeCloseTo(20 / 22)
    expect(report.representativeness.status).toBe('not-representative')
    expect(report.representativeness.blockers).toContain('accepted-coverage')
    expect(report.attribution.triggers.map((entry: { code: string }) => entry.code)).toEqual(['missing-suggestion-record'])
    expect(report.attribution.conclusionBlocked).toBe(true)
  })

  it('reports missing-suggestion-record and candidate-not-found as attribution triggers', () => {
    const stored: NextUpStorageRecord = {
      version: 2, turn: 2, baseSeq: 20, acceptKey: 'Tab',
      suggestions: [{ text: 'one', truncated: false, kind: 'proactive', category: 'correctness', leverage: 90 }],
    }
    const report = buildObservationReport({
      feedbackRecords: [
        accepted('s-missing', 2, 20, 0),
        accepted('s-gate', 2, 20, 99),
      ],
      exposureRecords: [],
      storedSuggestions: new Map([['s-gate', stored]]),
      now: END_MS + 1000,
    })
    expect(report.attribution.byCause['missing-suggestion-record']).toBe(1)
    expect(report.attribution.byCause['candidate-not-found']).toBe(1)
    expect(report.attribution.triggers.map((entry: { code: string }) => entry.code)).toEqual([
      'missing-suggestion-record', 'candidate-not-found',
    ])
    expect(report.attribution.conclusionBlocked).toBe(true)
    expect(report.representativeness.blockers).toContain('attribution-triggers-empty')
    expect(report.ranking.eligible).toBe(false)
  })

  it('runs the CLI against temp directories and returns the same fixed-window report shape', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nextup-observation-cli-'))
    try {
      const store = join(root, 'storages', 'nextup')
      await mkdir(join(store, 'feedback'), { recursive: true })
      await mkdir(join(store, 'exposure'), { recursive: true })
      await mkdir(join(store, 'sessions'), { recursive: true })
      const record = exposure('s-cli', 1, 10, 0, 'correctness')
      const feedback = accepted('s-cli', 1, 10, 0)
      await writeFile(join(store, 'exposure', 'e.json'), JSON.stringify({ version: 1, record }))
      await writeFile(join(store, 'feedback', 'f.json'), JSON.stringify({ version: 1, record: feedback }))
      const script = fileURLToPath(new URL('../scripts/observe-nextup.mjs', import.meta.url))
      const run = spawnSync(process.execPath, [script, '--since', OBSERVATION_PROTOCOL.window.start, '--until', OBSERVATION_PROTOCOL.window.end], {
        encoding: 'utf8', env: { ...process.env, DSH_HOME: root }, timeout: 30000,
      })
      expect(run.status).toBe(0)
      const report = JSON.parse(run.stdout)
      expect(report).toMatchObject({
        kind: 'nextup-real-data-observation', protocolId: OBSERVATION_PROTOCOL.id,
        window: { id: OBSERVATION_PROTOCOL.window.id, closed: true },
        acceptedExposed: { accepted: 1, exposed: 1, acceptedRate: 1 },
        visibility: { status: 'unverified' },
      })
      expect(run.stderr).toContain('observe:nextup: 1/1')
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  it('resolves --window presets and aliases while rejecting mixed or unknown window selectors', () => {
    expect(resolveObservationWindow(['--window', '2026-12-16']).id).toBe('v0.7-utc-day-2026-12-16')
    expect(resolveObservationWindow(['--window', '2026-12-17']).id).toBe(DEFAULT_WINDOW_ID)
    expect(resolveObservationWindow(['--window', 'next']).id).toBe(DEFAULT_WINDOW_ID)
    expect(resolveObservationWindow([]).id).toBe(DEFAULT_WINDOW_ID)
    expect(resolveObservationWindow(['--since', '2026-01-01T00:00:00Z', '--until', '2026-01-02T00:00:00Z']).id).toBe('custom-window')
    expect(() => resolveObservationWindow(['--window', 'bogus'])).toThrow('unknown --window')
    expect(() => resolveObservationWindow(['--window', 'next', '--since', '2026-01-01T00:00:00Z'])).toThrow('not both')
    expect(Object.keys(OBSERVATION_WINDOWS)).toEqual(['v0.7-utc-day-2026-12-16', 'v0.7-post-legacy-2026-12-17'])
  })

})

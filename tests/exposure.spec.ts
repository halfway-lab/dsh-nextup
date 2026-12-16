import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NextUpCandidate } from '../src/types.ts'
import type { NextUpExposureRecord, NextUpFeedbackRecord, NextUpStorageRecord } from '../src/domain.ts'
import { buildExposureRecords, diagnoseUnbackedAccepted, exposureStorageKey } from '../src/exposure.ts'
import { summarizeNextUpFeedback } from '../src/feedback.ts'
import { frameFeedbackCalibration } from '../src/standalone.ts'
import { nextUpDomainSpec, readExposureRecords, writeExposureRecords } from '../src/records.ts'
import { createFakeDomain } from './storage.ts'
import { loadExposureDirectory, loadFeedbackDirectory } from '../scripts/summarize-nextup-feedback.mjs'
import { backfillExposuresFromSessions } from '../scripts/backfill-nextup-exposures.mjs'

const CANDIDATES: NextUpCandidate[] = [
  { text: '低杠杆候选', truncated: false, kind: 'proactive', category: 'tests', leverage: 10 },
  { text: '最高杠杆候选', truncated: false, kind: 'proactive', category: 'correctness', leverage: 90 },
  { text: '目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。', truncated: false, kind: 'proactive', category: 'general' },
  { text: '下一句预测', truncated: false, kind: 'followup' },
]
const RECORD: NextUpStorageRecord = { version: 2, turn: 4, baseSeq: 20, acceptKey: 'Tab', suggestions: CANDIDATES }

function accepted(turn: number, baseSeq: number, leverage: number): NextUpFeedbackRecord {
  return {
    version: 1, sessionId: 's-feedback', turn, baseSeq, signal: 'accepted', candidateIndex: 0,
    candidateText: 'stability candidate', kind: 'proactive', category: 'stability', leverage, createdAt: turn,
  }
}

describe('exposure denominator', () => {
  it('logs every generated candidate with display rank, category, leverage and selectable flag', () => {
    const rows = buildExposureRecords('s-feedback', RECORD, 1700000000000)
    expect(rows.map(row => ({
      rank: row.rank, candidateIndex: row.candidateIndex, text: row.candidateText,
      kind: row.kind, category: row.category, leverage: row.leverage, selectable: row.selectable,
    }))).toEqual([
      { rank: 0, candidateIndex: 0, text: '最高杠杆候选', kind: 'proactive', category: 'correctness', leverage: 90, selectable: true },
      { rank: 1, candidateIndex: 1, text: '低杠杆候选', kind: 'proactive', category: 'tests', leverage: 10, selectable: true },
      { rank: 2, candidateIndex: 2, text: '下一句预测', kind: 'followup', category: null, leverage: null, selectable: true },
      { rank: 3, candidateIndex: 3, text: '目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。', kind: 'proactive', category: 'general', leverage: null, selectable: false },
    ])
    expect(rows.every(row => row.version === 1 && row.sessionId === 's-feedback' && row.turn === 4
      && row.baseSeq === 20 && row.createdAt === 1700000000000)).toBe(true)
    expect(exposureStorageKey(rows[0]!)).toMatch(/^ex-[0-9a-f]{32}$/)
    expect(exposureStorageKey(rows[0]!)).toBe(exposureStorageKey(rows[0]!))
    expect(exposureStorageKey(rows[0]!)).not.toBe(exposureStorageKey(rows[1]!))
    expect(nextUpDomainSpec.tables.exposure.valueSchema.safeParse(rows[0]).success).toBe(true)
    expect(nextUpDomainSpec.tables.exposure.valueSchema.safeParse({ ...rows[0], leverage: 101 }).success).toBe(false)
  })

  it('round-trips exposure rows and replaces a shorter re-generated group without stale slots', async () => {
    const domain = createFakeDomain()
    const rows = buildExposureRecords('s-feedback', RECORD, 1700000000000)
    await writeExposureRecords(domain as never, rows)
    expect(domain.exposurePuts).toBe(4)
    expect(readExposureRecords(domain as never)).toHaveLength(4)

    const shorter = buildExposureRecords('s-feedback', { ...RECORD, suggestions: [CANDIDATES[0]!, CANDIDATES[1]!] }, 1700000001000)
    await writeExposureRecords(domain as never, shorter)
    const after = readExposureRecords(domain as never).sort((a, b) => a.rank - b.rank)
    expect(after).toHaveLength(2)
    expect(after.map(row => row.rank)).toEqual([0, 1])
    expect(after.map(row => row.leverage)).toEqual([90, 10])
    expect(domain.exposureRecords.size).toBe(2)
  })

  it('reports accepted/exposed for the n=2 accepted feedback case instead of using only accepted rows', () => {
    const records: NextUpStorageRecord[] = [
      { version: 2, turn: 7, baseSeq: 2867, acceptKey: 'Tab', suggestions: [
        { text: 'stability candidate', truncated: false, kind: 'proactive', category: 'stability', leverage: 85 },
        { text: 'tests candidate', truncated: false, kind: 'proactive', category: 'tests', leverage: 50 },
      ] },
      { version: 2, turn: 8, baseSeq: 3296, acceptKey: 'Tab', suggestions: [
        { text: 'stability candidate', truncated: false, kind: 'proactive', category: 'stability', leverage: 80 },
        { text: 'correctness candidate', truncated: false, kind: 'proactive', category: 'correctness', leverage: 60 },
      ] },
    ]
    const rows = records.flatMap(record => buildExposureRecords('s-feedback', record, 1000))
    const feedback = [accepted(7, 2867, 85), accepted(8, 3296, 80)]
    const summary = summarizeNextUpFeedback(feedback, rows)
    expect(summary.rows).toBe(2)
    expect(summary.exposure).toMatchObject({ exposed: 4, accepted: 2, acceptedRate: 0.5, exposedSuggestionGroups: 2 })
    expect(summary.exposure.byLeverageBucket['70-89']).toEqual({ exposed: 2, accepted: 2, acceptedRate: 1 })
    expect(summary.exposure.byLeverageBucket['40-69']).toEqual({ exposed: 2, accepted: 0, acceptedRate: 0 })
    expect(summary.exposure.byCategory.stability).toEqual({ exposed: 2, accepted: 2, acceptedRate: 1 })
    expect(summary.exposure.byCategory.tests).toEqual({ exposed: 1, accepted: 0, acceptedRate: 0 })
    expect(summary.exposure.byCategory.correctness).toEqual({ exposed: 1, accepted: 0, acceptedRate: 0 })
  })

  it('separates legacy unbacked accepted rows from exposure-backed new rows in the same session', () => {
    const legacy = [accepted(7, 2867, 85), accepted(8, 3296, 80)]
    const newRecord: NextUpStorageRecord = { version: 2, turn: 9, baseSeq: 3354, acceptKey: 'Tab', suggestions: [
      { text: 'stability candidate', truncated: false, kind: 'proactive', category: 'stability', leverage: 88 },
      { text: 'tests candidate', truncated: false, kind: 'proactive', category: 'tests', leverage: 50 },
    ] }
    const rows = buildExposureRecords('s-feedback', newRecord, 1000)
    const newAccepted: NextUpFeedbackRecord = { ...accepted(9, 3354, 88) }
    const summary = summarizeNextUpFeedback([...legacy, newAccepted], rows)

    expect(summary.bySignal.accepted).toBe(3)
    expect(summary.exposure.accepted).toBe(1)
    expect(summary.exposure.exposed).toBe(2)
    expect(summary.exposure.acceptedRate).toBe(0.5)
    expect(summary.exposure.acceptedSignals).toBe(3)
    expect(summary.exposure.unbackedAccepted).toBe(2)
    expect(summary.exposure.legacyExcluded).toEqual({ exposed: 2, accepted: 1, acceptedRate: 0.5, exposedSuggestionGroups: 1 })
    expect(summary.exposure.legacyAccepted).toBe(2)
    expect(summary.exposure.overall).toEqual({
      accepted: 1, acceptedSignals: 3, exposed: 2, acceptedRate: 0.5, exposedSuggestionGroups: 1, unbackedAccepted: 2,
    })
    expect(summary.exposure.bySession['s-feedback']).toEqual({
      exposed: 2, accepted: 1, acceptedRate: 0.5, exposedSuggestionGroups: 1,
      acceptedSignals: 3, unbackedAccepted: 2, hasExposure: true,
    })
    expect(frameFeedbackCalibration(summary)).toContain('legacy/unrecoverable accepted excluded from acceptedRate: 2')
  })

  it('backfills a real denominator from the newest stored suggestion and never repeats groups', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nextup-exposure-backfill-'))
    const sessions = join(root, 'sessions')
    const exposures = join(root, 'exposure')
    try {
      await mkdir(sessions, { recursive: true })
      await writeFile(join(sessions, 's1.json'), JSON.stringify({ version: 1, record: RECORD }))
      const first = await backfillExposuresFromSessions(sessions, exposures, 1234)
      expect(first).toEqual({ sessionsRead: 1, invalidSessionFiles: 0, groupsBackfilled: 1, exposuresWritten: 4 })
      expect((await readdir(exposures)).length).toBe(4)
      const second = await backfillExposuresFromSessions(sessions, exposures, 5678)
      expect(second.exposuresWritten).toBe(0)
      const loaded = await loadExposureDirectory(exposures)
      expect(loaded.records).toHaveLength(4)
      expect(loaded.records.every(row => row.createdAt === 1234)).toBe(true)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('loads exposure directories with the same validation and reports their accepted/exposed rate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nextup-exposure-'))
    try {
      const record: NextUpStorageRecord = { version: 2, turn: 7, baseSeq: 2867, acceptKey: 'Tab', suggestions: [
        { text: 'stability candidate', truncated: false, kind: 'proactive', category: 'stability', leverage: 85 },
        { text: 'tests candidate', truncated: false, kind: 'proactive', category: 'tests', leverage: 20 },
      ] }
      const exposure = buildExposureRecords('s-feedback', record, 5)
      await writeFile(join(dir, 'first.json'), JSON.stringify({ version: 1, record: exposure[0] }))
      await writeFile(join(dir, 'second.json'), JSON.stringify(exposure[1]))
      const loaded = await loadExposureDirectory(dir)
      expect(loaded.filesRead).toBe(2)
      expect(loaded.records).toHaveLength(2)
      expect(loaded.invalid).toEqual([])
      const summary = summarizeNextUpFeedback([accepted(7, 2867, 85)], loaded.records)
      expect(summary.exposure).toMatchObject({ accepted: 1, exposed: 2, acceptedRate: 0.5 })
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('diagnoses unbacked accepted rows as recoverable, overwritten, missing-record or candidate-not-found', () => {
    const matched = buildExposureRecords('s-feedback', RECORD)[1]!
    const feedback = [
      accepted(4, 20, 90),
      { ...accepted(4, 20, 10), candidateIndex: 1 },
      { ...accepted(4, 20, 99), candidateIndex: 99 },
      { ...accepted(1, 1, 80), sessionId: 's-overwritten' },
      { ...accepted(1, 1, 80), sessionId: 's-missing' },
    ]
    const stored = new Map([
      ['s-feedback', RECORD],
      ['s-overwritten', { ...RECORD, turn: 5, baseSeq: 30 }],
    ])
    const diagnosis = diagnoseUnbackedAccepted(feedback, [matched], stored)
    expect(diagnosis).toMatchObject({
      acceptedSignals: 5,
      matchedAccepted: 1,
      unbackedAccepted: 4,
      recoverable: 1,
      unrecoverable: 3,
      byCause: {
        recoverable: 1, overwritten: 1, 'missing-suggestion-record': 1, 'candidate-not-found': 1, other: 0,
      },
    })
    expect(diagnosis.entries.map(entry => entry.cause).sort()).toEqual([
      'candidate-not-found', 'missing-suggestion-record', 'overwritten', 'recoverable',
    ])
    // Once the legitimate backfill replays the stored record, the recoverable
    // row becomes matched and only the genuinely unrecoverable rows remain.
    const afterBackfill = diagnoseUnbackedAccepted(feedback, buildExposureRecords('s-feedback', RECORD), stored)
    expect(afterBackfill).toMatchObject({ matchedAccepted: 2, unbackedAccepted: 3, recoverable: 0, unrecoverable: 3 })
    expect(afterBackfill.byCause.overwritten).toBe(1)
  })

  it('follows the README first-run backfill flow on a clean DSH_HOME and matches the exposure summary contract', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nextup-readme-flow-'))
    const nextup = join(root, 'storages', 'nextup')
    const rootPath = fileURLToPath(new URL('../', import.meta.url))
    try {
      await mkdir(join(nextup, 'sessions'), { recursive: true })
      await mkdir(join(nextup, 'feedback'), { recursive: true })
      await writeFile(join(nextup, 'sessions', 's-feedback.json'), JSON.stringify({ version: 1, record: RECORD }))
      await writeFile(join(nextup, 'feedback', 'matched.json'), JSON.stringify({ version: 1, record: accepted(4, 20, 90) }))
      await writeFile(join(nextup, 'feedback', 'legacy.json'), JSON.stringify({ version: 1, record: accepted(7, 2867, 85) }))
      const env = { ...process.env, DSH_HOME: root }

      const before = JSON.parse(execFileSync(process.execPath, [join(rootPath, 'scripts', 'summarize-nextup-feedback.mjs')], {
        cwd: rootPath, env, encoding: 'utf8',
      }))
      expect(before.validExposures).toBe(0)
      expect(before.summary.exposure.acceptedRate).toBeNull()

      const backfill = JSON.parse(execFileSync(process.execPath, [join(rootPath, 'scripts', 'backfill-nextup-exposures.mjs')], {
        cwd: rootPath, env, encoding: 'utf8',
      }))
      expect(backfill).toMatchObject({ sessionsRead: 1, invalidSessionFiles: 0, groupsBackfilled: 1, exposuresWritten: 4 })

      const after = JSON.parse(execFileSync(process.execPath, [join(rootPath, 'scripts', 'summarize-nextup-feedback.mjs')], {
        cwd: rootPath, env, encoding: 'utf8',
      }))
      expect(after.validExposures).toBe(4)
      expect(after.summary.exposure).toMatchObject({
        exposed: 3, accepted: 1, acceptedRate: 1 / 3, acceptedSignals: 2, unbackedAccepted: 1, legacyAccepted: 1,
        legacyExcluded: { exposed: 3, accepted: 1, acceptedRate: 1 / 3, exposedSuggestionGroups: 1 },
        overall: { accepted: 1, acceptedSignals: 2, exposed: 3, acceptedRate: 1 / 3, unbackedAccepted: 1 },
        bySession: {
          's-feedback': {
            exposed: 3, accepted: 1, acceptedRate: 1 / 3, acceptedSignals: 2, unbackedAccepted: 1,
            exposedSuggestionGroups: 1, hasExposure: true,
          },
        },
      })
      const loadedFeedback = await loadFeedbackDirectory(join(nextup, 'feedback'))
      const loadedExposure = await loadExposureDirectory(join(nextup, 'exposure'))
      const direct = summarizeNextUpFeedback(loadedFeedback.records, loadedExposure.records)
      expect(after.summary.exposure).toEqual(direct.exposure)
      expect(after.summary.exposure.acceptedRate).toBe(after.summary.exposure.legacyExcluded.acceptedRate)
      expect(after.summary.exposure.accepted / after.summary.exposure.exposed).toBe(after.summary.exposure.acceptedRate)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('reports a null accepted/exposed rate and zero accepted when no exposure rows exist', () => {
    const summary = summarizeNextUpFeedback([accepted(7, 2867, 85), accepted(8, 3296, 80)])
    expect(summary.bySignal.accepted).toBe(2)
    expect(summary.exposure).toMatchObject({ exposed: 0, accepted: 0, acceptedRate: null, exposedSuggestionGroups: 0 })
  })
})

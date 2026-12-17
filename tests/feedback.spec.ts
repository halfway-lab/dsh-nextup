/** Pure validation/canonicalization tests for the real-user feedback path. */
import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NextUpFeedbackPayload } from '../src/rpc-contract.ts'
import type { NextUpFeedbackRecord } from '../src/domain.ts'
import type { NextUpCandidate } from '../src/types.ts'
import { buildNextUpFeedbackRecord, displayedFeedbackCandidate, parseNextUpFeedbackPayload, summarizeNextUpFeedback } from '../src/feedback.ts'
import { feedbackStorageKey, nextUpDomainSpec, readFeedback, writeFeedback } from '../src/records.ts'
import { loadFeedbackDirectory } from '../scripts/summarize-nextup-feedback.mjs'
import { createFakeDomain } from './storage.ts'

const CANDIDATES: NextUpCandidate[] = [
  { text: '低杠杆候选', truncated: false, kind: 'proactive', category: 'tests', leverage: 10 },
  { text: '最高杠杆候选', truncated: false, kind: 'proactive', category: 'correctness', leverage: 90 },
  { text: '目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。', truncated: false, kind: 'proactive', category: 'general' },
  { text: '下一句预测', truncated: false, kind: 'followup' },
]

const VALID: NextUpFeedbackPayload = {
  sessionId: 's-feedback', turn: 4, baseSeq: 20, candidateIndex: 0, signal: 'accepted',
}

describe('nextup feedback payload validation', () => {
  it('accepts valid candidate-bound and dismissal payloads', () => {
    expect(parseNextUpFeedbackPayload(VALID)).toEqual(VALID)
    expect(parseNextUpFeedbackPayload({ ...VALID, candidateIndex: null, signal: 'dismissed' }))
      .toEqual({ ...VALID, candidateIndex: null, signal: 'dismissed' })
    expect(parseNextUpFeedbackPayload({ ...VALID, signal: 'worth_it' })).toEqual({ ...VALID, signal: 'worth_it' })
  })

  it('rejects malformed ids, turn/baseSeq and unknown signals', () => {
    for (const bad of [
      null, 'x', [],
      { ...VALID, sessionId: '' },
      { ...VALID, sessionId: ' padded ' },
      { ...VALID, sessionId: 'bad\u0000id' },
      { ...VALID, turn: 0 },
      { ...VALID, turn: 1.5 },
      { ...VALID, baseSeq: -1 },
      { ...VALID, signal: 'accepted_twice' },
    ]) expect(parseNextUpFeedbackPayload(bad)).toBeUndefined()
  })

  it('requires a candidate index for candidate signals and null for dismissal', () => {
    expect(parseNextUpFeedbackPayload({ ...VALID, candidateIndex: null })).toBeUndefined()
    expect(parseNextUpFeedbackPayload({ ...VALID, candidateIndex: -1 })).toBeUndefined()
    expect(parseNextUpFeedbackPayload({ ...VALID, candidateIndex: 1.5 })).toBeUndefined()
    expect(parseNextUpFeedbackPayload({ ...VALID, signal: 'dismissed' })).toBeUndefined()
    expect(parseNextUpFeedbackPayload({ ...VALID, signal: 'dismissed', candidateIndex: 1 })).toBeUndefined()
  })

  it('resolves the displayed index in leverage order and excludes fallback notes', () => {
    expect(displayedFeedbackCandidate(CANDIDATES, 0)?.text).toBe('最高杠杆候选')
    expect(displayedFeedbackCandidate(CANDIDATES, 1)?.text).toBe('低杠杆候选')
    expect(displayedFeedbackCandidate(CANDIDATES, 2)?.text).toBe('下一句预测')
    expect(displayedFeedbackCandidate(CANDIDATES, 3)).toBeUndefined()
    expect(displayedFeedbackCandidate(CANDIDATES, null)).toBeUndefined()
  })

  it('builds the durable record from host candidate metadata, not browser text', () => {
    const payload = parseNextUpFeedbackPayload(VALID)!
    const candidate = displayedFeedbackCandidate(CANDIDATES, 0)
    const record = buildNextUpFeedbackRecord(payload, candidate, 1700000000000)!
    expect(record).toEqual({
      version: 1, sessionId: 's-feedback', turn: 4, baseSeq: 20, signal: 'accepted',
      candidateIndex: 0, candidateText: '最高杠杆候选', kind: 'proactive',
      category: 'correctness', leverage: 90, createdAt: 1700000000000,
    })
    expect(buildNextUpFeedbackRecord(payload, undefined)).toBeUndefined()
    expect(buildNextUpFeedbackRecord({ ...payload, candidateIndex: null, signal: 'dismissed' }, undefined))
      .toMatchObject({ candidateText: null, leverage: null, kind: null, category: null })
  })
})

describe('nextup feedback durable store', () => {
  const payload = parseNextUpFeedbackPayload(VALID)!
  const record = buildNextUpFeedbackRecord(payload, displayedFeedbackCandidate(CANDIDATES, 0), 1700000000000)!

  it('derives a per-record-layout-safe key and changes it per signal', () => {
    const key = feedbackStorageKey(record)
    expect(key).toMatch(/^fb-[0-9a-f]{32}$/)
    expect(feedbackStorageKey({ ...record, signal: 'worth_it' })).not.toBe(key)
    expect(feedbackStorageKey({ ...record, candidateIndex: 1 })).not.toBe(key)
  })

  it('round-trips feedback and validates the durable schema', async () => {
    const domain = createFakeDomain()
    await writeFeedback(domain as never, record)
    expect(domain.feedbackPuts).toBe(1)
    expect(domain.feedbackRecords.get(feedbackStorageKey(record))).toEqual(record)
    expect(readFeedback(domain as never)).toEqual([record])
    expect(domain.records.size).toBe(0)
    expect(nextUpDomainSpec.tables.feedback.valueSchema.safeParse(record).success).toBe(true)
    expect(nextUpDomainSpec.tables.feedback.valueSchema.safeParse({ ...record, leverage: 101 }).success).toBe(false)
  })
});

describe('nextup feedback roll-up', () => {
  const row = (over: Partial<NextUpFeedbackRecord> = {}): NextUpFeedbackRecord => ({
    version: 1, sessionId: 's1', turn: 3, baseSeq: 20, signal: 'accepted',
    candidateIndex: 0, candidateText: '候选', kind: 'proactive', category: 'correctness',
    leverage: 90, createdAt: 1, ...over,
  })
  const rows: NextUpFeedbackRecord[] = [
    row(),
    row({ candidateIndex: 1, leverage: 30, candidateText: '低分候选' }),
    row({ signal: 'worth_it' }),
    row({ signal: 'not_worth_it' }),
    row({ signal: 'dismissed', candidateIndex: null, candidateText: null, kind: null, category: null, leverage: null }),
    row({ sessionId: 's2', candidateIndex: 0, leverage: 70, candidateText: '另一会话候选' }),
    row({ sessionId: 's2', signal: 'not_worth_it', candidateIndex: 0, leverage: 70 }),
  ]

  it('rolls up signals, groups, accepted indexes and leverage buckets', () => {
    const summary = summarizeNextUpFeedback(rows)
    expect(summary.rows).toBe(7)
    expect(summary.suggestionGroups).toBe(2)
    expect(summary.bySignal).toEqual({ accepted: 3, dismissed: 1, worth_it: 1, not_worth_it: 2 })
    expect(summary.explicitWorthIt).toEqual({ worthIt: 1, notWorthIt: 2, rate: 1 / 3 })
    expect(summary.dismissedGroups).toBe(1)
    expect(summary.acceptedCandidateIndexes).toEqual({ '0': 2, '1': 1 })
    expect(summary.acceptedByLeverageBucket).toEqual({ '90-100': 1, '0-39': 1, '70-89': 1 })
    expect(summary.explicitWorthByLeverageBucket['90-100']).toEqual({ worthIt: 1, notWorthIt: 1, rate: 0.5 })
    expect(summary.explicitWorthByLeverageBucket['70-89']).toEqual({ worthIt: 0, notWorthIt: 1, rate: 0 })
    expect(summary.explicitWorthByLeverageBucket.unscored).toEqual({ worthIt: 0, notWorthIt: 0, rate: null })
  })

  it('returns null rates instead of NaN for an empty store', () => {
    const zero = summarizeNextUpFeedback([])
    expect(zero.rows).toBe(0)
    expect(zero.explicitWorthIt.rate).toBeNull()
    expect(zero.explicitWorthByLeverageBucket.unscored.rate).toBeNull()
  })

  it('reads storage envelopes, bare rows and reports invalid files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nextup-feedback-'))
    try {
      await writeFile(join(dir, 'a.json'), JSON.stringify({ version: 1, record: rows[0] }))
      await writeFile(join(dir, 'b.json'), JSON.stringify(rows[2]))
      await writeFile(join(dir, 'bad.json'), '{}')
      const loaded = await loadFeedbackDirectory(dir)
      expect(loaded.filesRead).toBe(3)
      expect(loaded.records).toHaveLength(2)
      expect(loaded.invalid).toHaveLength(1)
      expect(summarizeNextUpFeedback(loaded.records).bySignal.worth_it).toBe(1)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('treats a missing feedback directory as no feedback yet', async () => {
    const missing = join(tmpdir(), 'nextup-feedback-does-not-exist-' + String(Date.now()))
    expect(await loadFeedbackDirectory(missing)).toEqual({ records: [], filesRead: 0, invalid: [] })
  })
})

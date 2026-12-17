/**
 * The durable suggestion store: how suggestions are persisted and reloaded
 * without ever touching the session log.
 *
 * Records live one per session under the `nextup` domain
 * (`<dshHome>/storages/nextup/sessions/`), so a write rewrites one session's
 * document. The record is disposable derived data: an unreadable record is
 * backed up and skipped rather than failing the boot.
 * @module dsh-nextup/records
 */

import { z } from 'zod'
import { createHash } from 'node:crypto'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { NextUpExposureRecord, NextUpFeedbackRecord, NextUpStorageRecord } from './domain.ts'
import { exposureStorageKey } from './exposure.ts'
import { nextUpProgressLedgerSchema, progressStorageKey, type NextUpProgressLedger } from './progress-ledger.ts'
import type { NextUpSuggestion } from './types.ts'

/** The stored-record name; also the domain's identity on the medium. */
export const NEXTUP_DOMAIN_NAME = 'nextup'

/** Validates one stored candidate at the durable boundary. */
const candidateSchema = z.object({
  text: z.string().min(1),
  truncated: z.boolean(),
  kind: z.enum(['followup', 'proactive']).optional(),
  category: z.enum(['correctness', 'tests', 'performance', 'security', 'stability', 'content', 'ux', 'maintainability', 'general']).optional(),
  leverage: z.number().int().min(0).max(100).optional(),
})

/** Validates one durable real-user feedback record. */
const feedbackRecordSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1).max(512),
  turn: z.number().int().nonnegative(),
  baseSeq: z.number().int().nonnegative(),
  signal: z.enum(['accepted', 'dismissed', 'worth_it', 'not_worth_it']),
  candidateIndex: z.number().int().nonnegative().nullable(),
  candidateText: z.string().min(1).nullable(),
  kind: z.enum(['followup', 'proactive']).nullable(),
  category: z.enum(['correctness', 'tests', 'performance', 'security', 'stability', 'content', 'ux', 'maintainability', 'general']).nullable(),
  leverage: z.number().int().min(0).max(100).nullable(),
  createdAt: z.number().int().nonnegative(),
}) as unknown as z.ZodType<NextUpFeedbackRecord>

/** Validates one exposure-denominator row (one per generated candidate). */
const exposureRecordSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1).max(512),
  turn: z.number().int().positive(),
  baseSeq: z.number().int().nonnegative(),
  rank: z.number().int().nonnegative(),
  candidateIndex: z.number().int().nonnegative(),
  candidateText: z.string().min(1),
  kind: z.enum(['followup', 'proactive']),
  category: z.enum(['correctness', 'tests', 'performance', 'security', 'stability', 'content', 'ux', 'maintainability', 'general']).nullable(),
  leverage: z.number().int().min(0).max(100).nullable(),
  selectable: z.boolean(),
  createdAt: z.number().int().nonnegative(),
}) as unknown as z.ZodType<NextUpExposureRecord>

/** Validates one stored suggestion record at the durable boundary. */
const storedSuggestionSchema = z.object({
  version: z.literal(2),
  turn: z.number().int().positive(),
  baseSeq: z.number().int().nonnegative(),
  suggestions: z.array(candidateSchema).min(1),
  acceptKey: z.string().min(1),
  route: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
  }).optional(),
}) as unknown as z.ZodType<NextUpStorageRecord>

/**
 * The suggestion domain: a `sessions` table keyed by session id (the complete
 * latest suggestion, whole-value — replaced, never patched) plus the additive
 * `feedback` table of bounded real-user signals. `per-record` layout keeps a
 * write to one small document rather than the whole unit.
 *
 * `invalidRecords: 'backup-and-skip'`: a record that fails the schema is
 * disposable derived data, so it must never cost the boot — the domain layer
 * moves the document aside and serves the session with no stored suggestion.
 */
export const nextUpDomainSpec = defineDomain({
  name: NEXTUP_DOMAIN_NAME,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  // feedback is additive: existing version-1 session records remain valid;
  // the new table simply starts empty and the per-record layout reads absent
  // rows as absent. Feedback rows are deliberately disposable derived data.
  tables: {
    sessions: domainTable<SessionId, NextUpStorageRecord>(storedSuggestionSchema),
    feedback: domainTable<string, NextUpFeedbackRecord>(feedbackRecordSchema),
    exposure: domainTable<string, NextUpExposureRecord>(exposureRecordSchema),
    progress: domainTable<string, NextUpProgressLedger>(nextUpProgressLedgerSchema),
  },
})

/** The opened suggestion domain (its `sessions` table is the read/write face). */
export type NextUpDomain = Domain<typeof nextUpDomainSpec>

/** One stored record, validated; the shape read back from the medium. */
export type StoredSuggestion = z.infer<typeof storedSuggestionSchema>

/**
 * The suggestion payload as persisted: the wire value plus the record version.
 * @param suggestion - the generated suggestion.
 * @returns the record to store.
 */
export function toStoredRecord(suggestion: NextUpSuggestion): NextUpStorageRecord {
  return {
    version: 2,
    turn: suggestion.turn,
    baseSeq: suggestion.baseSeq,
    suggestions: suggestion.suggestions.map(candidate => ({
      text: candidate.text,
      truncated: candidate.truncated,
      ...(candidate.kind !== undefined ? { kind: candidate.kind } : {}),
      ...(candidate.category !== undefined ? { category: candidate.category } : {}),
      ...(candidate.leverage !== undefined ? { leverage: candidate.leverage } : {}),
    })),
    acceptKey: suggestion.acceptKey,
    ...(suggestion.route !== undefined ? { route: suggestion.route } : {}),
  }
}

/**
 * Project one stored record onto the wire value the client reads.
 * @param record - a validated stored record.
 * @returns the suggestion payload, or `undefined` when the record is unusable.
 */
export function toSuggestion(record: unknown): NextUpSuggestion | undefined {
  const parsed = storedSuggestionSchema.safeParse(record)
  if (!parsed.success) return undefined
  const stored = parsed.data
  return {
    turn: stored.turn,
    baseSeq: stored.baseSeq,
    suggestions: stored.suggestions.map(candidate => ({
      text: candidate.text,
      truncated: candidate.truncated,
      ...(candidate.kind !== undefined ? { kind: candidate.kind } : {}),
      ...(candidate.category !== undefined ? { category: candidate.category } : {}),
      ...(candidate.leverage !== undefined ? { leverage: candidate.leverage } : {}),
    })),
    acceptKey: stored.acceptKey,
    ...(stored.route !== undefined ? { route: stored.route } : {}),
  }
}

/**
 * Read one session's stored suggestion.
 * @param domain - the opened suggestion domain.
 * @param sessionId - the session whose record is read.
 * @returns the stored suggestion, or `undefined` when none is usable.
 */
export function readSuggestion(
  domain: NextUpDomain,
  sessionId: SessionId,
): NextUpSuggestion | undefined {
  return toSuggestion(domain.table('sessions').get(sessionId))
}

/**
 * Persist one suggestion for a session, replacing any previous record.
 * @param domain - the opened suggestion domain.
 * @param sessionId - the session whose suggestion is stored.
 * @param suggestion - the generated suggestion.
 */
export async function writeSuggestion(
  domain: NextUpDomain,
  sessionId: SessionId,
  suggestion: NextUpSuggestion,
): Promise<void> {
  await domain.table('sessions').put(sessionId, toStoredRecord(suggestion))
}

/**
 * Drop one session's stored suggestion.
 * @param domain - the opened suggestion domain.
 * @param sessionId - the session whose record is removed.
 * @returns whether a record was present.
 */
export async function clearSuggestion(
  domain: NextUpDomain,
  sessionId: SessionId,
): Promise<boolean> {
  return await domain.table('sessions').delete(sessionId)
}

/**
 * Deterministic per-record key for one feedback signal. The per-record layout
 * accepts only [a-zA-Z0-9_-], so session ids are hashed instead of used raw.
 */
export function feedbackStorageKey(record: Pick<NextUpFeedbackRecord,
  'sessionId' | 'turn' | 'baseSeq' | 'signal' | 'candidateIndex'>): string {
  const identity = JSON.stringify([
    record.sessionId, record.turn, record.baseSeq, record.signal, record.candidateIndex,
  ])
  return 'fb-' + createHash('sha256').update(identity).digest('hex').slice(0, 32)
}

/** Persist one feedback event (same key overwrites its earlier timestamp). */
export async function writeFeedback(
  domain: NextUpDomain,
  record: NextUpFeedbackRecord,
): Promise<void> {
  await domain.table('feedback').put(feedbackStorageKey(record), record)
}

/** Read every feedback row; used by the export/aggregate step, not by UI reads. */
export function readFeedback(domain: NextUpDomain): NextUpFeedbackRecord[] {
  return [...domain.table('feedback').entries()].map(([, record]) => record)
}

/** Read one session's durable board-progress ledger, if any. */
export function readProgressLedger(domain: NextUpDomain, sessionId: string): NextUpProgressLedger | undefined {
  return domain.table('progress').get(progressStorageKey(sessionId)) as NextUpProgressLedger | undefined
}

/** Write one session's durable board-progress ledger. */
export async function writeProgressLedger(domain: NextUpDomain, ledger: NextUpProgressLedger): Promise<void> {
  await domain.table('progress').put(progressStorageKey(ledger.sessionId), ledger)
}

/** Read every exposure-denominator row (all generated candidates, feedback or not). */
export function readExposureRecords(domain: NextUpDomain): NextUpExposureRecord[] {
  return [...domain.table('exposure').entries()].map(([, record]) => record)
}

/**
 * Replace one suggestion group's exposure set with rows that all share
 * (sessionId, turn, baseSeq). Ranks absent from the new set are deleted so a
 * regenerated shorter list cannot leave phantom denominator slots.
 */
export async function writeExposureRecords(
  domain: NextUpDomain,
  records: readonly NextUpExposureRecord[],
): Promise<void> {
  if (records.length === 0) return
  const first = records[0]!
  const table = domain.table('exposure')
  const wanted = new Set(records.map(exposureStorageKey))
  for (const [key, record] of [...table.entries()]) {
    if (record.sessionId === first.sessionId && record.turn === first.turn
      && record.baseSeq === first.baseSeq && !wanted.has(key)) {
      await table.delete(key)
    }
  }
  for (const record of records) await table.put(exposureStorageKey(record), record)
}

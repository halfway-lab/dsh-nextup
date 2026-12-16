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
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { NextUpStorageRecord } from './domain.ts'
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
 * The suggestion domain: one `sessions` table keyed by session id, each record
 * the complete latest suggestion (whole-value discipline — the record is
 * replaced, never patched). `per-record` layout keeps a write to one session's
 * document rather than the whole unit.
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
  tables: { sessions: domainTable<SessionId, NextUpStorageRecord>(storedSuggestionSchema) },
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

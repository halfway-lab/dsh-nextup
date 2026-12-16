#!/usr/bin/env node
/**
 * Recover a real exposure denominator for the newest stored suggestion per session.
 *
 * Exposure logging shipped after some suggestions were generated. The sessions
 * table still holds one newest NextUpStorageRecord per session, including the
 * full generated candidate list, so those candidates can be replayed into the
 * exposure table exactly. Older overwritten turns stay unavailable — no rate is
 * invented for them.
 *
 * Usage:
 *   node scripts/backfill-nextup-exposures.mjs [--sessions-dir path] [--exposure-dir path]
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nextUpDomainSpec } from '../src/records.ts'
import { buildExposureRecords, exposureStorageKey } from '../src/exposure.ts'

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const dshHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
  ? process.env.DSH_HOME : join(homedir(), '.dsh')
export const defaultSessionsDir = join(dshHome, 'storages', 'nextup', 'sessions')
export const defaultExposureDir = join(dshHome, 'storages', 'nextup', 'exposure')
const sessionsDirectory = resolve(arg('--sessions-dir', defaultSessionsDir))
const exposureDirectory = resolve(arg('--exposure-dir', defaultExposureDir))
const sessionsSchema = nextUpDomainSpec.tables.sessions.valueSchema
const exposureSchema = nextUpDomainSpec.tables.exposure.valueSchema

function unwrapEnvelope(value) {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof value.record === 'object' && value.record !== null && !Array.isArray(value.record)) {
    return value.record
  }
  return value
}

/** Backfill exposure rows from the one stored suggestion record per session. */
export async function backfillExposuresFromSessions(sessionsDir, exposureDir, now = Date.now()) {
  let sessionFiles
  try { sessionFiles = (await readdir(sessionsDir)).filter(name => name.endsWith('.json')).sort() }
  catch (error) {
    if (error?.code === 'ENOENT') return { sessionsRead: 0, invalidSessionFiles: 0, groupsBackfilled: 0, exposuresWritten: 0 }
    throw error
  }
  let existing = []
  try { existing = await readdir(exposureDir) } catch (error) { if (error?.code !== 'ENOENT') throw error }
  const existingNames = new Set(existing)
  await mkdir(exposureDir, { recursive: true })
  let invalidSessionFiles = 0
  let groupsBackfilled = 0
  let exposuresWritten = 0
  for (const file of sessionFiles) {
    let record
    try {
      const parsed = JSON.parse(await readFile(join(sessionsDir, file), 'utf8'))
      const checked = sessionsSchema.safeParse(unwrapEnvelope(parsed))
      if (!checked.success) { invalidSessionFiles += 1; continue }
      record = checked.data
    } catch { invalidSessionFiles += 1; continue }
    const sessionId = file.slice(0, -'.json'.length)
    const rows = buildExposureRecords(sessionId, record, now)
    const keys = rows.map(exposureStorageKey)
    if (keys.some(key => existingNames.has(key + '.json'))) continue
    for (let i = 0; i < rows.length; i += 1) {
      const checked = exposureSchema.safeParse(rows[i])
      if (!checked.success) throw new Error('nextup: generated exposure failed schema')
      await writeFile(join(exposureDir, keys[i] + '.json'), JSON.stringify({ version: 1, record: checked.data }) + '\n')
      existingNames.add(keys[i] + '.json')
      exposuresWritten += 1
    }
    groupsBackfilled += 1
  }
  return { sessionsRead: sessionFiles.length, invalidSessionFiles, groupsBackfilled, exposuresWritten }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await backfillExposuresFromSessions(sessionsDirectory, exposureDirectory)
  process.stdout.write(JSON.stringify({ kind: 'nextup-exposure-backfill', sessionsDirectory, exposureDirectory, ...report }, null, 2) + '\n')
}

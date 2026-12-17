#!/usr/bin/env node
/**
 * Read the durable NextUp feedback table and print aggregate real-user signals.
 *
 * Default input: $DSH_HOME/storages/nextup/feedback (or ~/.dsh/...).
 * The storage backend wraps each value as { version, record }; both the wrapped
 * and bare record shapes are accepted here and validated with the same zod
 * schema the host uses at open time.
 *
 * Usage:
 *   node scripts/summarize-nextup-feedback.mjs [--dir path] [--out report.json]
 */

import { readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nextUpDomainSpec } from '../src/records.ts'
import { summarizeNextUpFeedback } from '../src/feedback.ts'

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const dshHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
  ? process.env.DSH_HOME : join(homedir(), '.dsh')
export const defaultFeedbackDir = join(dshHome, 'storages', 'nextup', 'feedback')
export const defaultExposureDir = join(dshHome, 'storages', 'nextup', 'exposure')
const directory = resolve(arg('--dir', defaultFeedbackDir))
const exposureDirectory = resolve(arg('--exposure-dir', defaultExposureDir))
const out = arg('--out', undefined)
const schema = nextUpDomainSpec.tables.feedback.valueSchema
const exposureSchema = nextUpDomainSpec.tables.exposure.valueSchema

function unwrapEnvelope(value) {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof value.record === 'object' && value.record !== null && !Array.isArray(value.record)) {
    return value.record
  }
  return value
}

/** Read and validate every JSON row in a feedback directory. */
export async function loadFeedbackDirectory(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { records: [], filesRead: 0, invalid: [] }
    throw error
  }
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort()
  const records = []
  const invalid = []
  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, file), 'utf8'))
      const checked = schema.safeParse(unwrapEnvelope(parsed))
      if (checked.success) records.push(checked.data)
      else invalid.push({ file, reason: checked.error.issues.map(issue => issue.message).slice(0, 3) })
    } catch (error) {
      invalid.push({ file, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { records, filesRead: files.length, invalid }
}

/** Read and validate every JSON exposure row in a directory. */
export async function loadExposureDirectory(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { records: [], filesRead: 0, invalid: [] }
    throw error
  }
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort()
  const records = []
  const invalid = []
  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, file), 'utf8'))
      const checked = exposureSchema.safeParse(unwrapEnvelope(parsed))
      if (checked.success) records.push(checked.data)
      else invalid.push({ file, reason: checked.error.issues.map(issue => issue.message).slice(0, 3) })
    } catch (error) {
      invalid.push({ file, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { records, filesRead: files.length, invalid }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
const loaded = await loadFeedbackDirectory(directory)
const exposures = await loadExposureDirectory(exposureDirectory)
const summary = summarizeNextUpFeedback(loaded.records, exposures.records)
const report = {
  kind: 'nextup-feedback-summary',
  generatedAt: new Date().toISOString(),
  directory,
  exposureDirectory,
  filesRead: loaded.filesRead,
  validRows: loaded.records.length,
  invalidFiles: loaded.invalid,
  exposureFilesRead: exposures.filesRead,
  validExposures: exposures.records.length,
  invalidExposureFiles: exposures.invalid,
  summary,
}
if (out !== undefined) await writeFile(resolve(out), JSON.stringify(report, null, 2) + '\n')
process.stdout.write(JSON.stringify(report, null, 2) + '\n')
if (loaded.filesRead === 0) {
  process.stderr.write('nextup feedback: no rows yet at ' + directory + '\n')
}
if (loaded.invalid.length > 0) {
  process.stderr.write('nextup feedback: skipped ' + loaded.invalid.length + ' invalid file(s)\n')
}
if (exposures.invalid.length > 0) {
  process.stderr.write('nextup feedback: skipped ' + exposures.invalid.length + ' invalid exposure file(s)\n')
}
}

#!/usr/bin/env node
/**
 * Permanent, CI-safe live negative smoke for verify:exposure.
 *
 * Builds two deliberately broken, non-empty NextUp stores in temp directories,
 * runs the REAL live CLI with --feedback-dir/--exposure-dir/--sessions-dir,
 * and requires exit 1 plus the exact attribution message for:
 *   - recoverable (accepted feedback exists but exposure was not backfilled)
 *   - other       (new accepted feedback has an unattributed source)
 *
 * The third attribution gap (legacyAccepted missing) is a report-contract
 * invariant covered by verify:exposure:fixture in the same check chain.
 * All temp data is removed before exit; no user data is read.
 */
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildExposureRecords } from '../src/exposure.ts'

const scriptsDirectory = dirname(fileURLToPath(import.meta.url))
const gateScript = join(scriptsDirectory, 'verify-exposure.mjs')
const projectRoot = join(scriptsDirectory, '..')
const SESSION_ID = 's-exposure-smoke'
const STORED = {
  version: 2, turn: 2, baseSeq: 20, acceptKey: 'Tab',
  suggestions: [
    { text: 'highest leverage', truncated: false, kind: 'proactive', category: 'correctness', leverage: 90 },
    { text: 'follow up', truncated: false, kind: 'followup' },
  ],
}

function accepted(turn, baseSeq) {
  return {
    version: 1, sessionId: SESSION_ID, turn, baseSeq, signal: 'accepted', candidateIndex: 0,
    candidateText: 'highest leverage', kind: 'proactive', category: 'correctness', leverage: 90, createdAt: turn,
  }
}

async function writeStore(root, { sessions, feedback, exposures }) {
  const nextup = join(root, 'storages', 'nextup')
  await mkdir(join(nextup, 'feedback'), { recursive: true })
  await mkdir(join(nextup, 'sessions'), { recursive: true })
  await mkdir(join(nextup, 'exposure'), { recursive: true })
  await writeFile(join(nextup, 'sessions', SESSION_ID + '.json'), JSON.stringify({ version: 1, record: sessions[0] }))
  for (let i = 0; i < feedback.length; i += 1) {
    await writeFile(join(nextup, 'feedback', 'f' + i + '.json'), JSON.stringify({ version: 1, record: feedback[i] }))
  }
  for (let i = 0; i < exposures.length; i += 1) {
    await writeFile(join(nextup, 'exposure', 'e' + i + '.json'), JSON.stringify({ version: 1, record: exposures[i] }))
  }
  return {
    feedbackDirectory: join(nextup, 'feedback'),
    exposureDirectory: join(nextup, 'exposure'),
    sessionsDirectory: join(nextup, 'sessions'),
  }
}

function runGate(paths) {
  const result = spawnSync(process.execPath, [
    gateScript,
    '--feedback-dir', paths.feedbackDirectory,
    '--exposure-dir', paths.exposureDirectory,
    '--sessions-dir', paths.sessionsDirectory,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  let output = null
  try { output = JSON.parse(result.stdout) } catch { /* the assertion below reports malformed output */ }
  return { status: result.status, stderr: result.stderr ?? '', output }
}

/** Run the two live negative temp-store cases and return their outcomes. */
export async function runExposureGateSmoke() {
  const roots = []
  const cases = []
  try {
    const recoverableRoot = await mkdtemp(join(tmpdir(), 'nextup-exposure-smoke-recoverable-'))
    roots.push(recoverableRoot)
    const recoverablePaths = await writeStore(recoverableRoot, {
      sessions: [STORED], feedback: [accepted(2, 20)], exposures: [],
    })
    const recoverable = runGate(recoverablePaths)
    cases.push({
      name: 'recoverable',
      ok: recoverable.status === 1
        && recoverable.stderr.includes('verify:exposure: FAIL')
        && recoverable.stderr.includes('1 accepted feedback row(s) are still recoverable from a stored suggestion')
        && recoverable.output?.ok === false
        && recoverable.output?.details?.recoverable === 1,
      status: recoverable.status,
      stderr: recoverable.stderr,
    })

    const otherRoot = await mkdtemp(join(tmpdir(), 'nextup-exposure-smoke-other-'))
    roots.push(otherRoot)
    const olderStored = { ...STORED, turn: 1, baseSeq: 5 }
    const otherPaths = await writeStore(otherRoot, {
      sessions: [olderStored], feedback: [accepted(2, 20)],
      exposures: buildExposureRecords(SESSION_ID, olderStored, 1000),
    })
    const other = runGate(otherPaths)
    cases.push({
      name: 'other',
      ok: other.status === 1
        && other.stderr.includes('verify:exposure: FAIL')
        && other.stderr.includes('1 accepted feedback row(s) have an unattributed source (cause=other)')
        && other.output?.ok === false
        && other.output?.details?.unattributed === 1,
      status: other.status,
      stderr: other.stderr,
    })

    return { ok: cases.every(entry => entry.ok), cases }
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true })
  }
}

/**
 * Red regression check: a temp copy of verify-exposure.mjs has its
 * other-attribution check removed (legacy behaviour). Running the smoke script
 * from that copy must itself exit 1, proving the smoke gate can catch healthy
 * but regressed gate code, not only corrupted data files.
 */
export async function runExposureGateSmokeRed() {
  const root = await mkdtemp(join(projectRoot, '.verify-exposure-smoke-red-'))
  try {
    await cp(join(projectRoot, 'scripts'), join(root, 'scripts'), { recursive: true })
    await cp(join(projectRoot, 'src'), join(root, 'src'), { recursive: true })
    await cp(join(projectRoot, 'package.json'), join(root, 'package.json'))
    const copiedGate = join(root, 'scripts', 'verify-exposure.mjs')
    const original = await readFile(copiedGate, 'utf8')
    const attribution = "    if ((byCause.other ?? 0) > 0) failures.push(byCause.other + ' accepted feedback row(s) have an unattributed source (cause=other)')\n"
    if (!original.includes(attribution)) throw new Error('red check: other-attribution anchor was not found in verify-exposure.mjs')
    await writeFile(copiedGate, original.replace(attribution, '    // red regression: legacy logic omitted the other-attribution failure\n'))
    const run = spawnSync(process.execPath, [join(root, 'scripts', 'verify-exposure-smoke.mjs')], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000,
      env: { ...process.env, NEXTUP_EXPOSURE_SMOKE_SKIP_RED: '1' },
    })
    let output = null
    try { output = JSON.parse(run.stdout) } catch { /* reported below */ }
    const other = output?.cases?.find(entry => entry.name === 'other')
    const detected = run.status === 1 && output?.status === 'fail' && other?.ok === false
    return { ok: detected, status: run.status, mutation: 'removed other-attribution check', otherCase: other ?? null, stderr: run.stderr ?? '' }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = await runExposureGateSmoke()
  const red = process.env.NEXTUP_EXPOSURE_SMOKE_SKIP_RED === '1'
    ? { ok: true, skipped: true }
    : await runExposureGateSmokeRed()
  const ok = result.ok && red.ok
  process.stdout.write(JSON.stringify({ kind: 'nextup-exposure-gate-smoke', status: ok ? 'pass' : 'fail', ...result, red }, null, 2) + '\n')
  if (ok) {
    process.stderr.write('verify:exposure:smoke: PASS — live temp-dir negative gate: recoverable, other; red mutation detected (mutated gate -> exit 1)\n')
  } else {
    process.stderr.write('verify:exposure:smoke: FAIL — a temp-dir negative case or the red regression check did not behave as required\n')
    for (const entry of result.cases) {
      if (!entry.ok) process.stderr.write('  - ' + entry.name + ' (status ' + entry.status + '): ' + entry.stderr.replaceAll('\n', ' | ') + '\n')
    }
    if (!red.ok) process.stderr.write('  - red regression: mutated gate status ' + red.status + '\n')
    process.exitCode = 1
  }
}

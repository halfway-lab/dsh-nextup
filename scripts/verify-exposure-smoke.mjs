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
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

function runGate(paths, executable = gateScript) {
  const result = spawnSync(process.execPath, [
    executable,
    '--feedback-dir', paths.feedbackDirectory,
    '--exposure-dir', paths.exposureDirectory,
    '--sessions-dir', paths.sessionsDirectory,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  let output = null
  try { output = JSON.parse(result.stdout) } catch { /* the assertion below reports malformed output */ }
  return { status: result.status, stderr: result.stderr ?? '', output }
}

/** Run the two live negative temp-store cases and return their outcomes. */
export async function runExposureGateSmoke(options = {}) {
  const gateExecutable = options.gateScriptPath ?? gateScript
  const roots = []
  const cases = []
  try {
    const recoverableRoot = await mkdtemp(join(tmpdir(), 'nextup-exposure-smoke-recoverable-'))
    roots.push(recoverableRoot)
    const recoverablePaths = await writeStore(recoverableRoot, {
      sessions: [STORED], feedback: [accepted(2, 20)], exposures: [],
    })
    const recoverable = runGate(recoverablePaths, gateExecutable)
    cases.push({
      name: 'recoverable',
      ok: recoverable.status === 1
        && recoverable.output?.ok === false
        && recoverable.output?.details?.recoverable === 1
        && (recoverable.output?.failureCodes ?? []).includes('recoverable'),
      status: recoverable.status,
      failureCodes: recoverable.output?.failureCodes ?? null,
      stderr: recoverable.stderr,
    })

    const otherRoot = await mkdtemp(join(tmpdir(), 'nextup-exposure-smoke-other-'))
    roots.push(otherRoot)
    const olderStored = { ...STORED, turn: 1, baseSeq: 5 }
    const otherPaths = await writeStore(otherRoot, {
      sessions: [olderStored], feedback: [accepted(2, 20)],
      exposures: buildExposureRecords(SESSION_ID, olderStored, 1000),
    })
    const other = runGate(otherPaths, gateExecutable)
    cases.push({
      name: 'other',
      ok: other.status === 1
        && other.output?.ok === false
        && other.output?.details?.unattributed === 1
        && (other.output?.failureCodes ?? []).includes('other'),
      status: other.status,
      failureCodes: other.output?.failureCodes ?? null,
      stderr: other.stderr,
    })

    return { ok: cases.every(entry => entry.ok), cases }
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true })
  }
}

/**
 * Red regression checks: generate temp mutant gate wrappers that separately
 * drop the structured failureCodes `other` and `recoverable`. Run the smoke
 * script with env overrides; each mutant must make smoke exit 1 with its
 * matching case bad and the other case passing. This uses failureCodes/details
 * only — no source-text anchor matching. Wrapper output is validated before any
 * ok:false is accepted: valid JSON, a failureCodes array, and exactly the
 * baseline codes minus the dropped code. A wrapper syntax/module-load error is
 * red, never "caught".
 */
export async function runExposureGateSmokeRed(options = {}) {
  const baseline = options.baseline ?? await runExposureGateSmoke()
  const injectSyntaxError = options.injectWrapperSyntaxError === true
    || process.env.NEXTUP_EXPOSURE_SMOKE_INJECT_WRAPPER_SYNTAX_ERROR === '1'
  const root = await mkdtemp(join(projectRoot, '.verify-exposure-smoke-red-'))
  try {
    const smokeScript = fileURLToPath(import.meta.url)
    const baselineCodes = new Map((baseline.cases ?? []).map(entry => [entry.name, entry.failureCodes]))
    const result = []
    for (const mutation of ['other', 'recoverable']) {
      const importUrl = pathToFileURL(gateScript).href
      const wrapperPath = join(root, 'mutant-gate-' + mutation + '.mjs')
      const wrapper = [
        'import { exposureGatePaths, verifyExposureData } from ' + JSON.stringify(importUrl),
        'const DROP = ' + JSON.stringify(mutation),
        'const { evaluation } = await verifyExposureData(exposureGatePaths())',
        'const pairs = (evaluation.failureCodes ?? []).map((code, index) => ({ code, message: (evaluation.failures ?? [])[index] }))',
        'const kept = pairs.filter(item => item.code !== DROP)',
        'const mutated = { ...evaluation, ok: !evaluation.skipped && kept.length === 0, failureCodes: kept.map(item => item.code), failures: kept.map(item => item.message) }',
        'process.stdout.write(JSON.stringify({ kind: "nextup-exposure-gate", status: mutated.skipped ? "skip" : mutated.ok ? "pass" : "fail", ...mutated }) + "\\n")',
        'if (!mutated.ok && !mutated.skipped) { process.stderr.write("verify:exposure: FAIL (mutant dropped " + DROP + ")\\n"); process.exitCode = 1 }',
      ].join('\n')
      await writeFile(wrapperPath, wrapper + '\n' + (injectSyntaxError ? 'const = deliberate_wrapper_syntax_error\n' : ''))
      const run = spawnSync(process.execPath, [smokeScript], {
        encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000,
        env: {
          ...process.env,
          NEXTUP_EXPOSURE_SMOKE_SKIP_RED: '1',
          NEXTUP_EXPOSURE_GATE_SCRIPT: wrapperPath,
        },
      })
      let output = null
      let outputError = null
      try { output = JSON.parse(run.stdout) } catch (error) { outputError = String(error) }
      const badCase = output?.cases?.find(entry => entry.name === mutation)
      const actualCodes = badCase?.failureCodes
      const validationErrors = []
      if (output === null) validationErrors.push('wrapper smoke output was not valid JSON: ' + (outputError ?? 'empty stdout'))
      if (output !== null && output.kind !== 'nextup-exposure-gate-smoke') validationErrors.push('wrapper smoke JSON kind missing')
      if (run.status !== 1) validationErrors.push('wrapper smoke exit status was ' + run.status + ', expected 1')
      if (output?.status !== 'fail') validationErrors.push('wrapper smoke status was not fail')
      if (badCase === undefined) validationErrors.push('matching smoke case missing: ' + mutation)
      else if (badCase.ok !== false) validationErrors.push('matching smoke case was not reported ok:false')
      if (!Array.isArray(actualCodes)) {
        validationErrors.push('wrapper did not output a failureCodes array (syntax/module-load error?)')
      } else {
        const baseCodes = baselineCodes.get(mutation)
        if (!Array.isArray(baseCodes)) validationErrors.push('baseline failureCodes missing for ' + mutation)
        else {
          const expected = [...baseCodes].filter(code => code !== mutation).sort()
          const got = [...actualCodes].sort()
          if (JSON.stringify(got) !== JSON.stringify(expected)) validationErrors.push(
            'failureCodes was not exactly baseline minus ' + mutation + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(got),
          )
        }
      }
      const otherCases = (output?.cases ?? []).filter(entry => entry.name !== mutation)
      if (otherCases.length === 0 || !otherCases.every(entry => entry.ok === true)) validationErrors.push('unrelated smoke case did not stay green')
      result.push({
        name: mutation, droppedFailureCode: mutation,
        smokeStatus: run.status,
        caught: validationErrors.length === 0,
        expectedFailureCodes: [...(baselineCodes.get(mutation) ?? [])].filter(code => code !== mutation).sort(),
        actualFailureCodes: Array.isArray(actualCodes) ? actualCodes : null,
        validationErrors,
        badCase: badCase ?? null,
      })
    }
    return { ok: result.length === 2 && result.every(entry => entry.caught), mutations: result }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = await runExposureGateSmoke({ gateScriptPath: process.env.NEXTUP_EXPOSURE_GATE_SCRIPT })
  const red = process.env.NEXTUP_EXPOSURE_SMOKE_SKIP_RED === '1'
    ? { ok: true, skipped: true }
    : await runExposureGateSmokeRed({ baseline: result })
  const redValidationErrors = (red.mutations ?? []).some(entry => (entry.validationErrors ?? []).length > 0)
  const ok = result.ok && red.ok && !redValidationErrors
  process.stdout.write(JSON.stringify({ kind: 'nextup-exposure-gate-smoke', ...result, red, ok, status: ok ? 'pass' : 'fail' }, null, 2) + '\n')
  if (ok) {
    process.stderr.write('verify:exposure:smoke: PASS — live temp-dir negative gate: recoverable, other; red mutations detected (other + recoverable -> exit 1)\n')
  } else {
    process.stderr.write('verify:exposure:smoke: FAIL — a temp-dir negative case or the red regression check did not behave as required\n')
    for (const entry of result.cases) {
      if (!entry.ok) process.stderr.write('  - ' + entry.name + ' (status ' + entry.status + '): ' + entry.stderr.replaceAll('\n', ' | ') + '\n')
    }
    if (!red.ok) {
      for (const entry of red.mutations ?? []) {
        if (!entry.caught) process.stderr.write('  - red regression ' + entry.name + ': ' + (entry.validationErrors ?? []).join('; ') + '\n')
      }
    }
    process.exitCode = 1
  }
}

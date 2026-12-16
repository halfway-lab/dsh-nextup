#!/usr/bin/env node
/**
 * Run the unit suite once and verify that the current test/file totals match
 * the counts recorded in CHANGELOG.md (latest release entry) and AGENTS.md.
 *
 * Reports containing skipped, todo, or failed tests fail the check as well:
 * the release notes claim the recorded tests pass, so a green count check must
 * not hide tests that did not run.
 *
 * Usage: node scripts/verify-test-counts.mjs
 * @module dsh-nextup/scripts/verify-test-counts
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const vitestBin = join(packageRoot, 'node_modules', 'vitest', 'vitest.mjs')

/** Return the 1-based line number of a string index. */
export function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

/**
 * Validate documented "N files / M tests" and "N unit tests" mentions.
 * @param options - label, text, actual counts, and formatting switches.
 * @returns every mismatch with its source line.
 */
export function collectDocumentedCountMismatches(options) {
  const {
    label, text, fileCount, testCount, lineOffset = 0, requireMentions = false,
  } = options
  const failures = []
  let mentions = 0

  const pairPattern = /(\d+)\s+(?:test\s+)?files\s*\/\s*(\d+)\s+tests\b/gi
  for (const match of text.matchAll(pairPattern)) {
    mentions += 1
    if (Number(match[1]) === fileCount && Number(match[2]) === testCount) continue
    failures.push(
      label + ':' + (lineOf(text, match.index) + lineOffset) + ': documented ' + match[1] +
      ' files / ' + match[2] + ' tests, actual ' + fileCount + ' files / ' + testCount + ' tests',
    )
  }

  const unitPattern = /(\d+)\s+unit tests\b/gi
  for (const match of text.matchAll(unitPattern)) {
    mentions += 1
    if (Number(match[1]) === testCount) continue
    failures.push(
      label + ':' + (lineOf(text, match.index) + lineOffset) + ': documented ' + match[1] +
      ' unit tests, actual ' + testCount + ' tests',
    )
  }

  if (requireMentions && mentions === 0) failures.push(label + ': no test count documented')
  return failures
}

/**
 * Extract the latest "## " release section from CHANGELOG.md.
 * @returns section text plus line offset, or null when no release heading exists.
 */
export function extractLatestReleaseSection(changelog) {
  const heading = /^##\s+[^\n]*\n/m.exec(changelog)
  if (heading === null) return null
  const next = changelog.indexOf('\n## ', heading.index + 1)
  return {
    text: changelog.slice(heading.index, next === -1 ? changelog.length : next),
    lineOffset: lineOf(changelog, heading.index) - 1,
    start: heading.index,
    end: next === -1 ? changelog.length : next,
  }
}

/** Rewrite every documented count mention in place, preserving surrounding wording. */
export function rewriteTestCountMentions(text, fileCount, testCount) {
  return text
    .replace(/(\d+)(\s+(?:test\s+)?files\s*\/\s*)(\d+)(\s+tests\b)/gi, (_match, _files, middle, _tests, tail) => (
      String(fileCount) + middle + String(testCount) + tail
    ))
    .replace(/(\d+)(\s+unit tests\b)/gi, (_match, _count, suffix) => String(testCount) + suffix)
}

/** Rewrite AGENTS.md and only the latest CHANGELOG release entry. */
export function rewriteDocumentedCounts({ agents, changelog, fileCount, testCount }) {
  const nextAgents = rewriteTestCountMentions(agents, fileCount, testCount)
  const latest = extractLatestReleaseSection(changelog)
  if (latest === null) return { agents: nextAgents, changelog }
  const rewritten = rewriteTestCountMentions(latest.text, fileCount, testCount)
  return {
    agents: nextAgents,
    changelog: changelog.slice(0, latest.start) + rewritten + changelog.slice(latest.end),
  }
}

/**
 * Write documented-count updates with all-or-nothing validation and rollback.
 * Every replacement is computed and validated before disk is touched; if a
 * later file write fails, originals are copied to same-directory temporary
 * backups before the first write and restored with `rename` on failure.
 */
export function writeDocumentedCounts({
  agents,
  changelog,
  agentsPath,
  changelogPath,
  fileCount,
  testCount,
  writeFile = writeFileSync,
  renameFile = renameSync,
  removeFile = path => rmSync(path, { force: true }),
}) {
  const rewritten = rewriteDocumentedCounts({ agents, changelog, fileCount, testCount })
  const failures = verifyDocumentedCounts({
    agents: rewritten.agents,
    changelog: rewritten.changelog,
    fileCount,
    testCount,
  })
  if (failures.length > 0) return { changed: [], failures }

  const pending = []
  if (rewritten.agents !== agents) {
    pending.push({ name: 'AGENTS.md', path: agentsPath, before: agents, after: rewritten.agents })
  }
  if (rewritten.changelog !== changelog) {
    pending.push({
      name: 'CHANGELOG.md', path: changelogPath, before: changelog, after: rewritten.changelog,
    })
  }

  const backups = new Map()
  const written = []
  let current = null
  let phase = 'backup'
  let currentBackup = null
  try {
    let suffix = 0
    for (const entry of pending) {
      current = entry
      const backupPath = entry.path + '.nextup-counts-backup-' +
        process.pid + '-' + Date.now() + '-' + suffix
      suffix += 1
      currentBackup = backupPath
      writeFile(backupPath, entry.before)
      backups.set(entry, backupPath)
      currentBackup = null
    }
    phase = 'write'
    current = null
    for (const entry of pending) {
      current = entry
      writeFile(entry.path, entry.after)
      written.push(entry)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const label = current === null ? 'unknown file' : current.name
    const writeFailures = [
      (phase === 'backup' ? 'backup write failed for ' : 'write failed for ') + label + ': ' + message,
    ]
    if (phase === 'backup' && currentBackup !== null) {
      try {
        removeFile(currentBackup)
      } catch (cleanupError) {
        writeFailures.push(
          'backup cleanup failed for ' + label + ': ' +
          (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
        )
      }
    }
    const rollbackFailed = new Set()
    if (phase === 'write') {
      const rollbackTargets = written.slice()
      if (current !== null && !rollbackTargets.includes(current)) rollbackTargets.push(current)
      for (const entry of rollbackTargets.reverse()) {
        const backupPath = backups.get(entry)
        if (backupPath === undefined) continue
        try {
          renameFile(backupPath, entry.path)
          backups.delete(entry)
        } catch (rollbackError) {
          rollbackFailed.add(entry)
          writeFailures.push(
            'rollback failed for ' + entry.name + ': ' +
            (rollbackError instanceof Error ? rollbackError.message : String(rollbackError)),
          )
        }
      }
    }
    for (const [entry, backupPath] of backups) {
      if (rollbackFailed.has(entry)) continue
      try {
        removeFile(backupPath)
      } catch (cleanupError) {
        writeFailures.push(
          'backup cleanup failed for ' + entry.name + ': ' +
          (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
        )
      }
    }
    return { changed: [], failures: writeFailures }
  }

  const cleanupFailures = []
  for (const [entry, backupPath] of backups) {
    try {
      removeFile(backupPath)
    } catch (cleanupError) {
      cleanupFailures.push(
        'backup cleanup failed for ' + entry.name + ': ' +
        (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
      )
    }
  }
  return { changed: pending.map(entry => entry.name), failures: cleanupFailures }
}

/**
 * Compare AGENTS.md and the latest CHANGELOG release entry against the suite.
 * Historical CHANGELOG sections are intentionally ignored.
 */
export function verifyDocumentedCounts({ agents, changelog, fileCount, testCount }) {
  const failures = collectDocumentedCountMismatches({
    label: 'AGENTS.md',
    text: agents,
    fileCount,
    testCount,
    requireMentions: true,
  })
  const latest = extractLatestReleaseSection(changelog)
  if (latest === null) {
    failures.push('CHANGELOG.md: no release entry found')
  } else {
    failures.push(...collectDocumentedCountMismatches({
      label: 'CHANGELOG.md (latest entry)',
      text: latest.text,
      fileCount,
      testCount,
      lineOffset: latest.lineOffset,
      requireMentions: true,
    }))
  }
  return failures
}

/**
 * Read and validate the file/test totals from a Vitest JSON report.
 * skipped/todo tests stay in the totals; vitestReportIssues() reports them.
 */
export function summarizeVitestReport(report) {
  if (report === null || typeof report !== 'object') {
    throw new Error('Vitest JSON report must be an object')
  }
  if (!Array.isArray(report.testResults)) {
    throw new Error('Vitest JSON report is missing testResults')
  }
  for (const field of [
    'numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests',
  ]) {
    if (typeof report[field] !== 'number') {
      throw new Error('Vitest JSON report is missing numeric ' + field)
    }
  }
  return {
    fileCount: report.testResults.length,
    testCount: report.numTotalTests,
    passedCount: report.numPassedTests,
    failedCount: report.numFailedTests,
    skippedCount: report.numPendingTests,
    todoCount: report.numTodoTests,
  }
}

/** Report skipped, todo, or failed tests that would make a passing count misleading. */
export function vitestReportIssues(summary) {
  const issues = []
  if (summary.failedCount > 0) {
    issues.push('Vitest report: ' + summary.failedCount + ' failed tests')
  }
  if (summary.skippedCount > 0) {
    issues.push(
      'Vitest report: ' + summary.skippedCount +
      ' skipped tests; all unit tests must run for documented counts',
    )
  }
  if (summary.todoCount > 0) {
    issues.push(
      'Vitest report: ' + summary.todoCount +
      ' todo tests; all unit tests must run for documented counts',
    )
  }
  return issues
}

function main() {
  const args = process.argv.slice(2)
  const unknownArgs = args.filter(arg => arg !== '--write')
  if (unknownArgs.length > 0) {
    console.error('verify-test-counts: unknown arguments: ' + unknownArgs.join(' '))
    process.exitCode = 1
    return
  }
  const writeMode = args.includes('--write')
  const reportDir = mkdtempSync(join(tmpdir(), 'nextup-test-counts-'))
  const reportPath = join(reportDir, 'vitest-report.json')
  let exitCode = 0

  try {
    const run = spawnSync(process.execPath, [
      vitestBin,
      'run',
      '--reporter=default',
      '--reporter=json',
      '--outputFile=' + reportPath,
    ], { cwd: packageRoot, stdio: 'inherit' })
    if (run.error) throw run.error
    if (run.status !== 0) {
      console.error('verify-test-counts: unit suite failed; documentation counts not checked')
      exitCode = run.status ?? 1
      return
    }
    if (!existsSync(reportPath)) throw new Error('vitest did not write ' + reportPath)

    const summary = summarizeVitestReport(JSON.parse(readFileSync(reportPath, 'utf8')))
    const reportIssues = vitestReportIssues(summary)
    if (reportIssues.length > 0) {
      for (const issue of reportIssues) console.error('  - ' + issue)
      console.error('verify-test-counts: unit suite reported skipped/todo/failed tests')
      exitCode = 1
      return
    }

    const agentsPath = join(packageRoot, 'AGENTS.md')
    const changelogPath = join(packageRoot, 'CHANGELOG.md')
    const agents = readFileSync(agentsPath, 'utf8')
    const changelog = readFileSync(changelogPath, 'utf8')
    if (writeMode) {
      const result = writeDocumentedCounts({
        agents,
        changelog,
        agentsPath,
        changelogPath,
        fileCount: summary.fileCount,
        testCount: summary.testCount,
      })
      if (result.failures.length > 0) {
        for (const failure of result.failures) console.error('  - ' + failure)
        console.error('verify-test-counts: failed to update documented counts')
        exitCode = 1
        return
      }
      if (result.changed.length > 0) {
        console.log(
          'verify-test-counts: updated ' + result.changed.join(', ') + ' to ' + summary.fileCount +
          ' test files / ' + summary.testCount + ' tests',
        )
      } else {
        console.log(
          'verify-test-counts: docs already match ' + summary.fileCount + ' test files / ' +
          summary.testCount + ' tests',
        )
      }
      return
    }

    const failures = verifyDocumentedCounts({
      agents,
      changelog,
      fileCount: summary.fileCount,
      testCount: summary.testCount,
    })
    if (failures.length > 0) {
      for (const failure of failures) console.error('  - ' + failure)
      console.error('verify-test-counts: documented test counts do not match the actual suite')
      exitCode = 1
      return
    }
    console.log(
      'verify-test-counts: docs match ' + summary.fileCount + ' test files / ' +
      summary.testCount + ' tests',
    )
  } catch (error) {
    console.error('verify-test-counts: ' + (error instanceof Error ? error.message : String(error)))
    exitCode = 1
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
  }

  process.exitCode = exitCode
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

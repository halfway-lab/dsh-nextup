#!/usr/bin/env node
/**
 * Run the unit suite once and verify that the current test/file totals match
 * the counts recorded in CHANGELOG.md (latest release entry) and AGENTS.md.
 *
 * Usage: node scripts/verify-test-counts.mjs
 * @module dsh-nextup/scripts/verify-test-counts
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const vitestBin = join(packageRoot, 'node_modules', 'vitest', 'vitest.mjs')
const reportDir = mkdtempSync(join(tmpdir(), 'nextup-test-counts-'))
const reportPath = join(reportDir, 'vitest-report.json')
const failures = []
let exitCode = 0
let fileCount = 0
let testCount = 0

/** Return the 1-based line number of a string index. */
function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

/** Validate documented "N files / M tests" and "N unit tests" mentions. */
function checkDocumentedCounts(label, text, options) {
  let mentions = 0
  const pairPattern = /(\d+)\s+(?:test\s+)?files\s*\/\s*(\d+)\s+tests\b/gi
  for (const match of text.matchAll(pairPattern)) {
    mentions += 1
    if (Number(match[1]) === fileCount && Number(match[2]) === testCount) continue
    failures.push(
      label + ':' + (lineOf(text, match.index) + options.lineOffset) + ': documented ' + match[1] +
      ' files / ' + match[2] + ' tests, actual ' + fileCount + ' files / ' + testCount + ' tests',
    )
  }
  const unitPattern = /(\d+)\s+unit tests\b/gi
  for (const match of text.matchAll(unitPattern)) {
    mentions += 1
    if (Number(match[1]) === testCount) continue
    failures.push(
      label + ':' + (lineOf(text, match.index) + options.lineOffset) + ': documented ' + match[1] +
      ' unit tests, actual ' + testCount + ' tests',
    )
  }
  if (options.requireMentions && mentions === 0) {
    failures.push(label + ': no test count documented')
  }
}

if (!existsSync(vitestBin)) {
  console.error('verify-test-counts: vitest entry not found at ' + vitestBin)
  exitCode = 1
} else {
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
    } else {
      if (!existsSync(reportPath)) throw new Error('vitest did not write ' + reportPath)
      const report = JSON.parse(readFileSync(reportPath, 'utf8'))
      if (!Array.isArray(report.testResults) || typeof report.numTotalTests !== 'number') {
        throw new Error('vitest JSON report is missing testResults/numTotalTests')
      }
      fileCount = report.testResults.length
      testCount = report.numTotalTests

      const agents = readFileSync(join(packageRoot, 'AGENTS.md'), 'utf8')
      checkDocumentedCounts('AGENTS.md', agents, { requireMentions: true, lineOffset: 0 })

      const changelog = readFileSync(join(packageRoot, 'CHANGELOG.md'), 'utf8')
      const heading = /^##\s+[^\n]*\n/m.exec(changelog)
      if (heading === null) {
        failures.push('CHANGELOG.md: no release entry found')
      } else {
        const next = changelog.indexOf('\n## ', heading.index + 1)
        const section = changelog.slice(heading.index, next === -1 ? changelog.length : next)
        checkDocumentedCounts('CHANGELOG.md (latest entry)', section, {
          requireMentions: true,
          lineOffset: lineOf(changelog, heading.index) - 1,
        })
      }

      if (failures.length > 0) {
        for (const failure of failures) console.error('  - ' + failure)
        console.error('verify-test-counts: documented test counts do not match the actual suite')
        exitCode = 1
      } else {
        console.log(
          'verify-test-counts: docs match ' + fileCount + ' test files / ' + testCount + ' tests',
        )
      }
    }
  } catch (error) {
    console.error('verify-test-counts: ' + (error instanceof Error ? error.message : String(error)))
    exitCode = 1
  } finally {
    rmSync(reportDir, { recursive: true, force: true })
  }
}

process.exitCode = exitCode

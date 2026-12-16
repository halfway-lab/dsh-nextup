import { describe, expect, it } from 'vitest'
import {
  collectDocumentedCountMismatches,
  extractLatestReleaseSection,
  rewriteDocumentedCounts,
  rewriteTestCountMentions,
  summarizeVitestReport,
  verifyDocumentedCounts,
  vitestReportIssues,
  writeDocumentedCounts,
} from '../scripts/verify-test-counts.mjs'

const VALID_AGENTS = [
  '## Commands',
  'pnpm test            # 300 unit tests (vitest)',
  '- Tests: 16 files / 300 tests.',
  '- Tests: 16 files / 300 tests.',
].join('\n')

const VALID_CHANGELOG = [
  '# Changelog',
  '',
  '## v0.9.0',
  '',
  '- 16 test files / 300 tests pass',
  '',
  '## v0.8.0',
  '',
  '- 15 files / 281 tests pass (historical counts are ignored)',
].join('\n')

describe('verify-test-counts parsing', () => {
  it('checks every N files / M tests and N unit tests mention in AGENTS.md', () => {
    const text = [
      'pnpm test # 300 unit tests (vitest)',
      '- Tests: 16 files / 300 tests.',
      '- Tests: 16 files / 299 tests.',
      '- Tests: 15 files / 300 tests.',
      '- Tests: 16 files / 300 tests.',
      'pnpm test # 301 unit tests (vitest)',
    ].join('\n')
    expect(collectDocumentedCountMismatches({
      label: 'AGENTS.md', text, fileCount: 16, testCount: 300, requireMentions: true,
    })).toEqual([
      'AGENTS.md:3: documented 16 files / 299 tests, actual 16 files / 300 tests',
      'AGENTS.md:4: documented 15 files / 300 tests, actual 16 files / 300 tests',
      'AGENTS.md:6: documented 301 unit tests, actual 300 tests',
    ])
    expect(collectDocumentedCountMismatches({
      label: 'AGENTS.md', text: VALID_AGENTS, fileCount: 16, testCount: 300, requireMentions: true,
    })).toEqual([])
  })

  it('accepts valid AGENTS.md and latest CHANGELOG counts while ignoring older entries', () => {
    expect(verifyDocumentedCounts({
      agents: VALID_AGENTS, changelog: VALID_CHANGELOG, fileCount: 16, testCount: 300,
    })).toEqual([])
  })

  it('fails when the latest release entry is missing or documents no count', () => {
    expect(verifyDocumentedCounts({
      agents: VALID_AGENTS,
      changelog: '# Changelog\n\nNo release headings here.\n',
      fileCount: 16,
      testCount: 300,
    })).toEqual(['CHANGELOG.md: no release entry found'])
    expect(verifyDocumentedCounts({
      agents: VALID_AGENTS,
      changelog: '# Changelog\n\n## v0.9.0\n\n- Notes only\n\n## v0.8.0\n\n- 16 test files / 300 tests pass\n',
      fileCount: 16,
      testCount: 300,
    })).toEqual(['CHANGELOG.md (latest entry): no test count documented'])
    expect(extractLatestReleaseSection('# Changelog\n\nNo headings')).toBeNull()
  })

  it('reports skipped/todo Vitest tests instead of silently counting them as passing', () => {
    const summary = summarizeVitestReport({
      numTotalTests: 5,
      numPassedTests: 3,
      numFailedTests: 0,
      numPendingTests: 1,
      numTodoTests: 1,
      testResults: [{ name: 'a.spec.ts' }, { name: 'b.spec.ts' }],
    })
    expect(summary).toEqual({
      fileCount: 2,
      testCount: 5,
      passedCount: 3,
      failedCount: 0,
      skippedCount: 1,
      todoCount: 1,
    })
    expect(vitestReportIssues(summary)).toEqual([
      'Vitest report: 1 skipped tests; all unit tests must run for documented counts',
      'Vitest report: 1 todo tests; all unit tests must run for documented counts',
    ])
    expect(vitestReportIssues({ ...summary, skippedCount: 0, todoCount: 0 })).toEqual([])
  })

  it('rejects malformed Vitest JSON reports', () => {
    expect(() => summarizeVitestReport({ testResults: [] }))
      .toThrow('missing numeric numTotalTests')
    expect(() => summarizeVitestReport({
      testResults: null,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
    })).toThrow('missing testResults')
  })

  it('rewrites every documented count in place while preserving wording', () => {
    const text = [
      'pnpm test # 281 unit tests (vitest)',
      '- Tests: 15 files / 281 tests.',
      '- 15 test files / 281 tests pass',
    ].join('\n')
    expect(rewriteTestCountMentions(text, 16, 286)).toBe([
      'pnpm test # 286 unit tests (vitest)',
      '- Tests: 16 files / 286 tests.',
      '- 16 test files / 286 tests pass',
    ].join('\n'))
  })

  it('rewrites only the latest CHANGELOG release entry', () => {
    const changelog = [
      '# Changelog',
      '',
      '## v0.9.0',
      '',
      '- 16 test files / 300 tests pass',
      '',
      '## v0.8.0',
      '',
      '- 15 test files / 281 tests pass',
    ].join('\n')
    const rewritten = rewriteDocumentedCounts({
      agents: VALID_AGENTS,
      changelog,
      fileCount: 16,
      testCount: 310,
    })
    expect(rewritten.agents).toContain('# 310 unit tests (vitest)')
    expect(rewritten.agents).toContain('16 files / 310 tests')
    expect(rewritten.changelog).toContain('## v0.9.0\n\n- 16 test files / 310 tests pass')
    expect(rewritten.changelog).toContain('## v0.8.0\n\n- 15 test files / 281 tests pass')
    expect(verifyDocumentedCounts({
      agents: rewritten.agents,
      changelog: rewritten.changelog,
      fileCount: 16,
      testCount: 310,
    })).toEqual([])
  })

  it('does not write either file when one documented count cannot be rewritten', () => {
    const writes = []
    const result = writeDocumentedCounts({
      agents: VALID_AGENTS,
      changelog: [
        '# Changelog',
        '',
        '## v0.9.0',
        '',
        '- Notes only',
        '',
        '## v0.8.0',
        '',
        '- 16 test files / 300 tests pass',
      ].join('\n'),
      agentsPath: '/repo/AGENTS.md',
      changelogPath: '/repo/CHANGELOG.md',
      fileCount: 16,
      testCount: 310,
      writeFile: (path, content) => writes.push([path, content]),
    })
    expect(writes).toEqual([])
    expect(result).toEqual({
      changed: [],
      failures: ['CHANGELOG.md (latest entry): no test count documented'],
    })
  })

  it('rolls back the first file when writing the second file fails', () => {
    const files = new Map([
      ['/repo/AGENTS.md', VALID_AGENTS],
      ['/repo/CHANGELOG.md', VALID_CHANGELOG],
    ])
    let calls = 0
    const result = writeDocumentedCounts({
      agents: VALID_AGENTS,
      changelog: VALID_CHANGELOG,
      agentsPath: '/repo/AGENTS.md',
      changelogPath: '/repo/CHANGELOG.md',
      fileCount: 16,
      testCount: 310,
      writeFile: (path, content) => {
        calls += 1
        if (calls === 2) throw new Error('EIO')
        files.set(path, content)
      },
    })
    expect(result).toEqual({
      changed: [],
      failures: ['write failed for CHANGELOG.md: EIO'],
    })
    expect(files.get('/repo/AGENTS.md')).toBe(VALID_AGENTS)
    expect(files.get('/repo/CHANGELOG.md')).toBe(VALID_CHANGELOG)
  })
})

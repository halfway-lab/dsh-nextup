import { describe, expect, it } from 'vitest'
import {
  findCredentialFindings, findCredentialFindingsInPatch, RECENT_COMMIT_WINDOW, resolveHistoryDepth, resolveScanRoots,
} from '../scripts/check-no-credentials.mjs'
import { resolve } from 'node:path'

function labels(text: string): string[] {
  return findCredentialFindings(text).map(finding => finding.label)
}

describe('credential scanner', () => {
  it('flags high-confidence provider token shapes', () => {
    expect(labels('token=' + 'ghp_' + 'A'.repeat(40))).toContain('GitHub token')
    expect(labels('key ' + 'sk-' + 'b'.repeat(24))).toContain('OpenAI-style secret key')
    expect(labels('AKIA' + '1234567890ABCDEF')).toContain('AWS access key id')
    expect(labels('xoxb-' + '1234567890-abcdefghijkl')).toContain('Slack token')
  })

  it('flags literal environment assignments but not runtime lookups or placeholders', () => {
    const ghTokenName = 'GH_TOKEN'
    const apiKeyName = 'DEEPSEEK_API_KEY'
    expect(labels(ghTokenName + '=' + 'c'.repeat(24))).toContain('literal environment credential')
    expect(labels(apiKeyName + '="' + 'd'.repeat(24) + '"')).toContain('literal environment credential')
    expect(findCredentialFindings('const token = process.env.GH_TOKEN')).toEqual([])
    expect(findCredentialFindings('env: DEEPSEEK_API_KEY: $' + '{{ secrets.DEEPSEEK_API_KEY }}')).toEqual([])
    expect(findCredentialFindings('GH_TOKEN=<secret-token>')).toEqual([])
    expect(findCredentialFindings('token budget and password reset flow')).toEqual([])
  })

  it('scans added lines in diffs, including ignored-directory files, but not removed lines', () => {
    const fakeToken = 'ghp_' + 'A'.repeat(40)
    const envSecret = 'GH_TOKEN=' + 'e'.repeat(24)
    const patch = [
      'commit:' + 'a'.repeat(40),
      'diff --git a/.artifacts/tmp.sh b/.artifacts/tmp.sh',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/.artifacts/tmp.sh',
      '@@ -0,0 +1,3 @@',
      '+#!/bin/sh',
      '+' + envSecret,
      '+' + fakeToken,
      'diff --git a/removed.txt b/removed.txt',
      'deleted file mode 100644',
      '--- a/removed.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-' + fakeToken,
    ].join('\n')
    expect(findCredentialFindingsInPatch(patch)).toEqual([
      { commit: 'a'.repeat(40), file: '.artifacts/tmp.sh', line: 2, label: 'literal environment credential' },
      { commit: 'a'.repeat(40), file: '.artifacts/tmp.sh', line: 3, label: 'GitHub token' },
    ])
  })

  it('resolves SECRETS_HISTORY_DEPTH with 0 as full history', () => {
    expect(resolveHistoryDepth(undefined)).toBe(RECENT_COMMIT_WINDOW)
    expect(resolveHistoryDepth('')).toBe(RECENT_COMMIT_WINDOW)
    expect(resolveHistoryDepth('0')).toBe(0)
    expect(resolveHistoryDepth('12')).toBe(12)
    expect(() => resolveHistoryDepth('-1')).toThrow('SECRETS_HISTORY_DEPTH must be a non-negative integer')
    expect(() => resolveHistoryDepth('all')).toThrow('SECRETS_HISTORY_DEPTH must be a non-negative integer')
  })

  it('resolves repeated --root flags and SECRETS_SCAN_ROOTS for workspace sibling scans', () => {
    expect(resolveScanRoots(['--root', 'a', '--root=b'], '', '/workspace')).toEqual([
      resolve('/workspace', 'a'), resolve('/workspace', 'b'),
    ])
    expect(resolveScanRoots([], 'c:d', '/workspace')).toEqual([
      resolve('/workspace', 'c'), resolve('/workspace', 'd'),
    ])
    expect(resolveScanRoots([], '', '/workspace')).toHaveLength(1)
    expect(() => resolveScanRoots(['--unknown'], '', '/workspace')).toThrow('unknown argument')
    expect(() => resolveScanRoots(['--root'], '', '/workspace')).toThrow('--root requires a directory')
  })
})

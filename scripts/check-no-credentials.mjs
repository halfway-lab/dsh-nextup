#!/usr/bin/env node
/**
 * Refuse hardcoded credential material in repository files.
 *
 * Scans tracked and untracked-but-not-ignored text files, the staged diff and
 * the added lines of the latest five commits for high-confidence token shapes
 * and literal environment-secret assignments. Test fixtures must assemble fake
 * credentials at runtime so this check stays allowlist-free.
 *
 * Usage: node scripts/check-no-credentials.mjs
 * @module dsh-nextup/scripts/check-no-credentials
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Number of recent commits whose added diff lines are scanned. */
export const RECENT_COMMIT_WINDOW = 5

/** High-confidence credential shapes plus literal env-secret assignments. */
export const CREDENTIAL_PATTERNS = [
  { label: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { label: 'OpenAI-style secret key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'AWS access key id', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'Slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: 'Stripe restricted key', pattern: /\brk_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { label: 'private key block', pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
  { label: 'compact JWT', pattern: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g },
  {
    label: 'literal environment credential',
    pattern: /\b(?:GH_TOKEN|GITHUB_TOKEN|DEEPSEEK_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|NPM_TOKEN|AWS_SECRET_ACCESS_KEY)\s*[:=]\s*(?:"[^"\n$<]{16,}"|'[^'\n$<]{16,}'|[A-Za-z0-9_\-]{16,})/g,
  },
]

/**
 * Find credential-shaped substrings in one text.
 * @param text - file content to inspect.
 * @returns matches with labels and offsets, sorted by position.
 */
export function findCredentialFindings(text) {
  const findings = []
  for (const rule of CREDENTIAL_PATTERNS) {
    rule.pattern.lastIndex = 0
    let match
    while ((match = rule.pattern.exec(text)) !== null) {
      findings.push({ label: rule.label, index: match.index })
    }
  }
  return findings.sort((left, right) => left.index - right.index)
}

/**
 * Find credentials in added (`+`) lines of a unified diff or `git log -p`
 * output. Removed lines are ignored; commit headers emitted by
 * `--format=commit:%H` are preserved on findings.
 * @param patchText - unified diff text.
 * @returns added-line findings with commit (when present), file and line.
 */
export function findCredentialFindingsInPatch(patchText) {
  const findings = []
  let commit
  let file = null
  let line = 0
  let inHunk = false
  for (const rawLine of patchText.split('\n')) {
    const commitMatch = /^commit:([0-9a-f]{40})$/.exec(rawLine)
    if (commitMatch !== null) {
      commit = commitMatch[1]
      file = null
      inHunk = false
      continue
    }
    if (rawLine.startsWith('diff --git ')) {
      inHunk = false
      file = null
      continue
    }
    if (!inHunk && rawLine.startsWith('+++ ')) {
      const header = rawLine.slice(4)
      file = header.startsWith('b/') ? header.slice(2) : header === '/dev/null' ? null : header
      continue
    }
    if (!inHunk) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine)
      if (hunk !== null) {
        line = Number(hunk[1]) - 1
        inHunk = true
      }
      continue
    }
    if (file === null) continue
    if (rawLine.startsWith('+')) {
      line += 1
      const text = rawLine.slice(1)
      for (const finding of findCredentialFindings(text)) {
        findings.push({
          ...(commit === undefined ? {} : { commit }),
          file,
          line,
          label: finding.label,
        })
      }
      continue
    }
    if (rawLine.startsWith(' ')) line += 1
  }
  return findings
}

/** 1-based line number of a text offset. */
function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

/** Repository files that are tracked or untracked-but-not-ignored. */
function repositoryFiles() {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: packageRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  return listed.split('\0').filter(Boolean)
}

/** Run one read-only git command in the repository. */
function git(args) {
  return execFileSync('git', args, {
    cwd: packageRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
}

function main() {
  const failures = []
  let scanned = 0
  for (const file of repositoryFiles()) {
    const content = readFileSync(join(packageRoot, file))
    if (content.includes(0)) continue
    const text = content.toString('utf8')
    scanned += 1
    for (const finding of findCredentialFindings(text)) {
      failures.push(file + ':' + lineOf(text, finding.index) + ': ' + finding.label)
    }
  }

  const historyPatch = git([
    'log', '-p', '-n', String(RECENT_COMMIT_WINDOW),
    '--no-color', '--no-ext-diff', '--unified=0', '--format=commit:%H',
  ])
  for (const finding of findCredentialFindingsInPatch(historyPatch)) {
    failures.push(
      'commit ' + String(finding.commit).slice(0, 7) + ':' + finding.file + ':' +
      finding.line + ': ' + finding.label,
    )
  }

  const stagedPatch = git([
    'diff', '--cached', '--no-color', '--no-ext-diff', '--unified=0',
  ])
  for (const finding of findCredentialFindingsInPatch(stagedPatch)) {
    failures.push('staged:' + finding.file + ':' + finding.line + ': ' + finding.label)
  }

  if (failures.length > 0) {
    console.error('verify:secrets: potential hardcoded credentials found:')
    for (const failure of failures) console.error('  - ' + failure)
    console.error('Assemble fake values at runtime and load real secrets from gh auth or the environment.')
    process.exitCode = 1
    return
  }
  console.log(
    'verify:secrets: scanned ' + scanned + ' text files, last ' + RECENT_COMMIT_WINDOW +
    ' commits and the staged diff; no hardcoded credentials found',
  )
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

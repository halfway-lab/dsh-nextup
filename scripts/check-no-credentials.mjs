#!/usr/bin/env node
/**
 * Refuse hardcoded credential material in repository files.
 *
 * Scans tracked and untracked-but-not-ignored text files, the staged diff and
 * the added lines of recent commits (configurable via SECRETS_HISTORY_DEPTH;
 * 0 means all history) for high-confidence token shapes and literal
 * environment-secret assignments. Test fixtures must assemble fake credentials
 * at runtime. A narrow allowlist covers fake fixtures that predate that rule
 * and remain in repository history.
 *
 * Usage: node scripts/check-no-credentials.mjs [--root <dir>]...
 *        SECRETS_SCAN_ROOTS=<dir>:<dir> node scripts/check-no-credentials.mjs
 * @module dsh-nextup/scripts/check-no-credentials
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Number of recent commits whose added diff lines are scanned. */
export const RECENT_COMMIT_WINDOW = 5

/** Environment variable selecting history depth (0 = all commits). */
export const HISTORY_DEPTH_ENV = 'SECRETS_HISTORY_DEPTH'

/**
 * Historical fake test fixtures that predate runtime assembly; they were
 * removed from the working tree in 5d97732 but remain reachable in history.
 * The allowlist is exact (commit + file + line + label) so real secrets are
 * never suppressed by path or pattern.
 */
export const HISTORICAL_CREDENTIAL_ALLOWLIST = Object.freeze([
  {
    commit: 'ffd00c852d274b11cdb7fe236132cb6fa1ab0302',
    file: 'tests/provider.spec.ts',
    line: 70,
    label: 'OpenAI-style secret key',
  },
  {
    commit: 'ffd00c852d274b11cdb7fe236132cb6fa1ab0302',
    file: 'tests/provider.spec.ts',
    line: 86,
    label: 'OpenAI-style secret key',
  },
  {
    commit: 'ffd00c852d274b11cdb7fe236132cb6fa1ab0302',
    file: 'tests/transcript.spec.ts',
    line: 145,
    label: 'OpenAI-style secret key',
  },
  {
    commit: '76d43193c9d53293e1cda91651e1bda13e2c3632',
    file: 'tests/transcript.spec.ts',
    line: 131,
    label: 'OpenAI-style secret key',
  },
  {
    commit: '76d43193c9d53293e1cda91651e1bda13e2c3632',
    file: 'tests/transcript.spec.ts',
    line: 134,
    label: 'OpenAI-style secret key',
  },
])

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

/**
 * Resolve the history depth from its environment value.
 * @param raw - raw SECRETS_HISTORY_DEPTH value; empty/undefined uses the default.
 * @returns a non-negative integer; 0 scans all history.
 */
export function resolveHistoryDepth(raw) {
  if (raw === undefined || raw.trim() === '') return RECENT_COMMIT_WINDOW
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(HISTORY_DEPTH_ENV + ' must be a non-negative integer')
  }
  return Number(raw.trim())
}

/**
 * Resolve scan roots from repeated `--root` flags and/or SECRETS_SCAN_ROOTS.
 * With no explicit root the repository containing this script is scanned.
 * @param argv - CLI arguments after the script name.
 * @param envValue - SECRETS_SCAN_ROOTS (path-delimiter separated).
 * @param cwd - directory relative roots resolve against.
 * @returns unique absolute roots in input order.
 */
export function resolveScanRoots(argv = process.argv.slice(2), envValue = process.env.SECRETS_SCAN_ROOTS, cwd = process.cwd()) {
  const roots = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--root') {
      const value = argv[index + 1]
      if (value === undefined || value === '') throw new Error('--root requires a directory')
      roots.push(resolve(cwd, value))
      index += 1
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length)
      if (value === '') throw new Error('--root requires a directory')
      roots.push(resolve(cwd, value))
    } else {
      throw new Error('unknown argument: ' + arg)
    }
  }
  if (envValue !== undefined && envValue.trim() !== '') {
    for (const item of envValue.split(delimiter)) {
      if (item.trim() !== '') roots.push(resolve(cwd, item))
    }
  }
  if (roots.length === 0) roots.push(packageRoot)
  return [...new Set(roots)]
}

/** Whether one historical diff finding is an allowlisted fake fixture. */
export function isAllowedHistoricalFinding(finding) {
  return HISTORICAL_CREDENTIAL_ALLOWLIST.some(entry => (
    entry.commit === finding.commit &&
    entry.file === finding.file &&
    entry.line === finding.line &&
    entry.label === finding.label
  ))
}

/** 1-based line number of a text offset. */
function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

/** Repository files that are tracked or untracked-but-not-ignored. */
function repositoryFiles(root) {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  return listed.split('\0').filter(Boolean)
}

/** Run one read-only git command in the repository. */
function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
}

/** Whether a scan root is the top of its own git work tree. */
function isGitRoot(root) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return resolve(top) === resolve(root)
  } catch {
    return false
  }
}

/** Walk a non-git root (e.g. an untracked workspace subdirectory). */
function filesystemFiles(root) {
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) files.push(relative(root, path))
    }
  }
  walk(root)
  return files.sort()
}

function main() {
  let historyDepth
  try {
    historyDepth = resolveHistoryDepth(process.env[HISTORY_DEPTH_ENV])
  } catch (error) {
    console.error('verify:secrets: ' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
    return
  }
  const failures = []
  const roots = resolveScanRoots()
  const labelled = roots.length > 1
  const prefixFor = (root, value) => labelled ? (relative(process.cwd(), root) || root) + '/' + value : value
  const summaries = []
  for (const root of roots) {
    const useGit = isGitRoot(root)
    const files = useGit ? repositoryFiles(root) : filesystemFiles(root)
    let scanned = 0
    for (const file of files) {
      const content = readFileSync(join(root, file))
      if (content.includes(0)) continue
      const text = content.toString('utf8')
      scanned += 1
      for (const finding of findCredentialFindings(text)) {
        failures.push(prefixFor(root, file + ':' + lineOf(text, finding.index) + ': ' + finding.label))
      }
    }

    if (useGit) {
      const historyPatch = git(root, [
        'log', '-p',
        ...(historyDepth > 0 ? ['-n', String(historyDepth)] : []),
        '--no-color', '--no-ext-diff', '--unified=0', '--format=commit:%H',
      ])
      for (const finding of findCredentialFindingsInPatch(historyPatch)) {
        if (isAllowedHistoricalFinding(finding)) continue
        failures.push(prefixFor(root,
          'commit ' + String(finding.commit).slice(0, 7) + ':' + finding.file + ':' +
          finding.line + ': ' + finding.label,
        ))
      }

      const stagedPatch = git(root, [
        'diff', '--cached', '--no-color', '--no-ext-diff', '--unified=0',
      ])
      for (const finding of findCredentialFindingsInPatch(stagedPatch)) {
        failures.push(prefixFor(root, 'staged:' + finding.file + ':' + finding.line + ': ' + finding.label))
      }
    }

    summaries.push(
      (labelled ? (relative(process.cwd(), root) || root) + ': ' : '') +
      'scanned ' + scanned + ' text files, ' +
      (useGit
        ? (historyDepth === 0 ? 'all commits' : 'last ' + historyDepth + ' commits') + ' and the staged diff'
        : 'non-git directory (no history/staged diff)') +
      '; no hardcoded credentials found',
    )
  }

  if (failures.length > 0) {
    console.error('verify:secrets: potential hardcoded credentials found:')
    for (const failure of failures) console.error('  - ' + failure)
    console.error('Assemble fake values at runtime and load real secrets from gh auth or the environment.')
    process.exitCode = 1
    return
  }
  for (const summary of summaries) console.log('verify:secrets: ' + summary)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

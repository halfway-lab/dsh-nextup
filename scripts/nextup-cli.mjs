#!/usr/bin/env node
/**
 * NextUp standalone CLI — a DSH-free adapter over the shared prompt core.
 *
 * Commands:
 *   nextup-cli prompt  [--input snapshot.json] [--out prompt.json]
 *   nextup-cli parse   [--input response.txt] [--mode mixed] [--max-candidates 3]
 *   nextup-cli suggest [--input snapshot.json] [--base-url ...] [--model ...] [--api-key ...]
 *
 * The snapshot contains transcript pairs, optional task context, optional
 * session context and optional feedback rows. See docs/v0.7-standalone-core.md.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { buildStandalonePrompt, parseStandaloneCandidates, requestStandaloneCandidates } from '../src/standalone.ts'
import { rankCandidates } from '../src/browser/candidate-ranking.ts'

const HELP = [
  'NextUp standalone CLI (DSH-free)',
  '',
  'Usage:',
  '  node scripts/nextup-cli.mjs prompt  [--input snapshot.json] [--out prompt.json]',
  '  node scripts/nextup-cli.mjs parse   [--input response.txt] [--mode mixed] [--max-candidates 3] [--max-suggestion-chars 360]',
  '  node scripts/nextup-cli.mjs suggest [--input snapshot.json] [--model qwen4] [--base-url http://127.0.0.1:11434/v1] [--api-key KEY] [--out result.json]',
  '',
  'If --input is omitted the command reads from stdin.',
  'Environment: NEXTUP_LLM_BASE_URL, NEXTUP_LLM_MODEL, NEXTUP_LLM_API_KEY.',
].join('\n')

function parseArgs(argv) {
  const command = argv[0]
  const flags = {}
  for (let i = 1; i < argv.length; i += 1) {
    const item = argv[i]
    if (!item.startsWith('--')) throw new Error('unexpected argument: ' + item)
    const eq = item.indexOf('=')
    if (eq > 2) {
      flags[item.slice(2, eq)] = item.slice(eq + 1)
    } else {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) { flags[item.slice(2)] = true; continue }
      flags[item.slice(2)] = next
      i += 1
    }
  }
  return { command, flags }
}

async function readInput(path) {
  if (typeof path === 'string') return readFile(path, 'utf8')
  if (process.stdin.isTTY) throw new Error('no --input given and stdin is a terminal')
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}
function snapshotFrom(text) {
  let parsed
  try { parsed = JSON.parse(text) } catch (error) { throw new Error('invalid JSON: ' + (error instanceof Error ? error.message : String(error))) }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('snapshot must be a JSON object')
  return parsed
}
async function emit(value, out) {
  const text = JSON.stringify(value, null, 2) + '\n'
  if (typeof out === 'string') await writeFile(out, text)
  else process.stdout.write(text)
}
function numberFlag(flags, name) {
  if (flags[name] === undefined || flags[name] === true) return undefined
  const n = Number(flags[name])
  if (!Number.isFinite(n)) throw new Error('--' + name + ' must be a number')
  return n
}

async function prompt(flags) {
  const snapshot = snapshotFrom(await readInput(flags.input))
  const built = buildStandalonePrompt(snapshot)
  const out = { ...built, ...(built.feedbackSummary === undefined ? {} : { feedbackSummary: built.feedbackSummary }) }
  await emit(out, flags.out)
}

async function parse(flags) {
  const raw = await readInput(flags.input)
  const candidates = parseStandaloneCandidates(raw, {
    mode: typeof flags.mode === 'string' ? flags.mode : undefined,
    maxCandidates: numberFlag(flags, 'max-candidates'),
    maxSuggestionChars: numberFlag(flags, 'max-suggestion-chars'),
  })
  await emit({ candidates, ranked: rankCandidates(candidates) }, flags.out)
}

async function suggest(flags) {
  const snapshot = snapshotFrom(await readInput(flags.input))
  const built = buildStandalonePrompt(snapshot)
  if (flags['dry-run']) {
    await emit(built, flags.out)
    return
  }
  const baseUrl = typeof flags['base-url'] === 'string' ? flags['base-url'] : process.env.NEXTUP_LLM_BASE_URL
  const model = flags.model === undefined || flags.model === true ? process.env.NEXTUP_LLM_MODEL : flags.model
  if (typeof model !== 'string' || model.length === 0) throw new Error('missing model: pass --model or set NEXTUP_LLM_MODEL')
  const apiKey = typeof flags['api-key'] === 'string' ? flags['api-key'] : process.env.NEXTUP_LLM_API_KEY
  const result = await requestStandaloneCandidates(built, {
    model,
    ...(typeof baseUrl === 'string' ? { baseUrl } : {}),
    ...(typeof apiKey === 'string' ? { apiKey } : {}),
    ...(numberFlag(flags, 'max-output-tokens') === undefined ? {} : { maxOutputTokens: numberFlag(flags, 'max-output-tokens') }),
    ...(numberFlag(flags, 'timeout-ms') === undefined ? {} : { timeoutMs: numberFlag(flags, 'timeout-ms') }),
  })
  await emit(result, flags.out)
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2))
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') { process.stdout.write(HELP + '\n'); return }
  if (command === 'prompt') return prompt(flags)
  if (command === 'parse') return parse(flags)
  if (command === 'suggest') return suggest(flags)
  throw new Error('unknown command: ' + command + '\n' + HELP)
}
try { await main() } catch (error) { process.stderr.write('nextup: ' + (error instanceof Error ? error.message : String(error)) + '\n'); process.exitCode = 1 }

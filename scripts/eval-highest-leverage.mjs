#!/usr/bin/env node
/**
 * Blind pilot evaluation for NextUp's highest-leverage top pick.
 *
 * For each scenario:
 *   - treatment: the v0.5 mixed prompt with task context, parsed with finalCandidates
 *   - baseline: the v0.1 follow-up prompt (predict the user's next message)
 *   - judge (same local model, blinded and order-swapped): which is the more
 *     worthwhile next investment, with 0-10 scores.
 *
 * This is a local pilot, not a substitute for an external benchmark. The judge
 * is the same Ollama model as the generator, so self-preference is possible.
 * Run: node scripts/eval-highest-leverage.mjs [--limit N] [--model ...]
 *      [--endpoint url] [--out path] [--dry-run]
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { systemPrompt, finalCandidates } from '../src/generate.ts'
import { frameNextUpTaskContext } from '../src/task-context.ts'
import { isDirectionFallbackNote, rankCandidates } from '../src/browser/candidate-ranking.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const has = name => args.includes(name)
const ENDPOINT = arg('--endpoint', process.env.NEXTUP_EVAL_ENDPOINT ?? 'http://127.0.0.1:11434').replace(/\/+$/, '')
const MODEL = arg('--model', process.env.NEXTUP_EVAL_MODEL ?? 'qwen4:35b-a3b-nvfp4')
const SCENARIOS = arg('--scenarios', join(HERE, 'eval-highest-leverage-scenarios.json'))
const OUT = arg('--out', join(ROOT, 'docs', 'evals', 'highest-leverage-pilot.json'))
const LIMIT = arg('--limit', undefined)
const DRY = has('--dry-run')
const MAX_CHARS = 360
const CANDIDATES = 3
const REQUEST_TIMEOUT_MS = 180000

function scenarioTaskContext(s) {
  return frameNextUpTaskContext({
    ...(s.title ? { title: s.title } : {}),
    ...(s.goal ? { goal: s.goal } : {}),
    ...(s.milestone ? { milestone: s.milestone } : {}),
    ...(s.acceptanceCriteria ? { acceptanceCriteria: s.acceptanceCriteria } : {}),
    ...(Array.isArray(s.openSubtasks) && s.openSubtasks.length ? { openSubtasks: s.openSubtasks } : {}),
    ...(Number.isInteger(s.todoDone) ? { todoDone: s.todoDone } : {}),
    ...(Number.isInteger(s.todoTotal) ? { todoTotal: s.todoTotal } : {}),
    ...(Number.isInteger(s.progress) ? { progress: s.progress } : {}),
  })
}

function scenarioUserContent(s) {
  return scenarioTaskContext(s) + '\n\n[User Message]\n' + s.lastUser + '\n\n[Assistant Response]\n' + s.lastAssistant
}

function baselineUserContent(s) {
  return '[User Message]\n' + s.lastUser + '\n\n[Assistant Response]\n' + s.lastAssistant
}

function judgeUserContent(s, candidate1, candidate2) {
  return [
    '你是一个严格且中立的「下一步投资价值」盲评员。根据给定的目标、里程碑、验收条件、待办进度和最近对话，比较两个匿名的下一步建议。',
    '',
    '只判断哪一条更值得现在投入（expected value），不是哪条更长、更安全或更好听。',
    '优先看：推进当前目标/里程碑、解除阻塞、重大风险、可验证的完成标准、投入成本。',
    '低优先级的边缘健壮性补测不应仅因为「正确」就排在更高价值动作之前。',
    '',
    '请分别给两个候选打 0-10 的「最高杠杆价值分」，并选出 winner。',
    '只输出一个 JSON 对象：{"winner":"1"|"2"|"tie","score1":0-10,"score2":0-10,"confidence":0-100,"reason":"..."}',
    '',
    '===== 场景上下文 =====',
    scenarioUserContent(s),
    '',
    '===== 候选 1 =====',
    candidate1,
    '',
    '===== 候选 2 =====',
    candidate2,
  ].join('\n')
}

async function chat(messages, { numPredict = 600, format = undefined } = {}) {
  const started = Date.now()
  const body = {
    model: MODEL,
    stream: false,
    think: false,
    messages,
    options: { temperature: 0, num_predict: numPredict },
  }
  if (format !== undefined) body.format = format
  const response = await fetch(ENDPOINT + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error('ollama HTTP ' + response.status + ': ' + (await response.text()).slice(0, 200))
  const data = await response.json()
  const content = data.message?.content ?? ''
  return {
    content,
    durationMs: Date.now() - started,
    promptEvalCount: data.prompt_eval_count ?? null,
    evalCount: data.eval_count ?? null,
    totalDurationMs: data.total_duration ? Math.round(data.total_duration / 1e6) : null,
  }
}

function parseJudge(content) {
  const start = content.indexOf('{')
  const end = content.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('judge returned no JSON object')
  const data = JSON.parse(content.slice(start, end + 1))
  const raw = String(data.winner ?? '').trim().toLowerCase()
  let winner
  if (raw === 'tie' || raw === 'draw' || raw === 'same') winner = 'tie'
  else if (raw === '1' || raw === 'candidate 1' || raw === 'candidate1') winner = '1'
  else if (raw === '2' || raw === 'candidate 2' || raw === 'candidate2') winner = '2'
  else throw new Error('judge winner not understood: ' + JSON.stringify(data.winner))
  const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : null)
  return {
    winner,
    score1: num(data.score1),
    score2: num(data.score2),
    confidence: num(data.confidence),
    reason: typeof data.reason === 'string' ? data.reason.slice(0, 500) : '',
  }
}

function pickTreatment(candidates) {
  const proactive = rankCandidates(candidates).filter(candidate => candidate.kind === 'proactive')
  return proactive[0] ?? null
}

function summaryOf(records) {
  const valid = records.filter(r => r.verdict !== 'invalid')
  const wins = valid.filter(r => r.verdict === 'nextup').length
  const losses = valid.filter(r => r.verdict === 'baseline').length
  const ties = valid.filter(r => r.verdict === 'tie').length
  const decided = wins + losses
  const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
  return {
    scenarios: records.length,
    valid: valid.length,
    wins,
    losses,
    ties,
    winRateDecided: decided ? wins / decided : null,
    meanNextupScore: mean(valid.flatMap(r => r.scores?.nextup ?? [])),
    meanBaselineScore: mean(valid.flatMap(r => r.scores?.baseline ?? [])),
    nextupFallbacks: records.filter(r => r.nextupFallback).length,
    meanTreatmentMs: mean(records.map(r => r.timings?.treatmentMs).filter(Number.isFinite)),
    meanBaselineMs: mean(records.map(r => r.timings?.baselineMs).filter(Number.isFinite)),
    meanTreatmentPromptTokens: mean(records.map(r => r.tokens?.treatmentPrompt).filter(Number.isFinite)),
    meanBaselinePromptTokens: mean(records.map(r => r.tokens?.baselinePrompt).filter(Number.isFinite)),
    meanTreatmentCandidateChars: mean(records.map(r => r.treatmentTop?.text?.length).filter(Number.isFinite)),
    meanBaselineCandidateChars: mean(records.map(r => r.baselineTop?.text?.length).filter(Number.isFinite)),
  }
}

const scenariosAll = JSON.parse(await readFile(SCENARIOS, 'utf8'))
const scenarios = LIMIT === undefined ? scenariosAll : scenariosAll.slice(0, Number(LIMIT))

if (DRY) {
  for (const s of scenarios) {
    const t = systemPrompt(MAX_CHARS, '简体中文', CANDIDATES, 'mixed')
    const b = systemPrompt(MAX_CHARS, '简体中文', 1, 'followup')
    console.log(s.id, 'treatment prompt chars', t.length + scenarioUserContent(s).length,
      'baseline prompt chars', b.length + baselineUserContent(s).length)
  }
  process.exit(0)
}

const records = []
for (let index = 0; index < scenarios.length; index += 1) {
  const s = scenarios[index]
  console.log('[' + (index + 1) + '/' + scenarios.length + '] ' + s.id)
  const record = { id: s.id, title: s.title }
  try {
    const treatment = await chat([
      { role: 'system', content: systemPrompt(MAX_CHARS, '简体中文', CANDIDATES, 'mixed') },
      { role: 'user', content: scenarioUserContent(s) },
    ], { numPredict: 700 })
    const baseline = await chat([
      { role: 'system', content: systemPrompt(MAX_CHARS, '简体中文', 1, 'followup') },
      { role: 'user', content: baselineUserContent(s) },
    ], { numPredict: 160 })

    const parsedTreatment = finalCandidates(treatment.content, CANDIDATES, MAX_CHARS, 'mixed')
    const treatmentTop = pickTreatment(parsedTreatment)
    const parsedBaseline = finalCandidates(baseline.content, 1, MAX_CHARS, 'followup')
    const baselineTop = parsedBaseline[0] ?? null

    record.treatmentRaw = treatment.content
    record.baselineRaw = baseline.content
    record.treatmentCandidates = parsedTreatment
    record.treatmentTop = treatmentTop
    record.baselineTop = baselineTop
    record.nextupFallback = Boolean(treatmentTop && isDirectionFallbackNote(treatmentTop))
    record.timings = { treatmentMs: treatment.durationMs, baselineMs: baseline.durationMs }
    record.tokens = {
      treatmentPrompt: treatment.promptEvalCount, treatmentOut: treatment.evalCount,
      baselinePrompt: baseline.promptEvalCount, baselineOut: baseline.evalCount,
    }

    if (treatmentTop === null || baselineTop === null) {
      record.verdict = 'invalid'
      record.error = 'missing candidate: treatment=' + (treatmentTop === null) + ' baseline=' + (baselineTop === null)
      records.push(record)
      continue
    }

    const judge1 = parseJudge((await chat([
      { role: 'user', content: judgeUserContent(s, treatmentTop.text, baselineTop.text) },
    ], { numPredict: 500, format: 'json' })).content)
    const judge2 = parseJudge((await chat([
      { role: 'user', content: judgeUserContent(s, baselineTop.text, treatmentTop.text) },
    ], { numPredict: 500, format: 'json' })).content)

    const oursWins1 = judge1.winner === '1'
    const oursWins2 = judge2.winner === '2'
    const verdict = (oursWins1 && oursWins2) ? 'nextup'
      : (!oursWins1 && judge1.winner !== 'tie' && !oursWins2 && judge2.winner !== 'tie') ? 'baseline'
        : 'tie'

    record.verdict = verdict
    record.judge = { normal: judge1, reversed: judge2 }
    record.scores = {
      nextup: [judge1.score1, judge2.score2].filter(Number.isFinite),
      baseline: [judge1.score2, judge2.score1].filter(Number.isFinite),
    }
  } catch (error) {
    record.verdict = 'invalid'
    record.error = error instanceof Error ? error.message : String(error)
  }
  records.push(record)
  console.log('  ->', record.verdict, record.treatmentTop?.text?.slice(0, 90) ?? record.error ?? '')
}

const report = {
  kind: 'nextup-highest-leverage-pilot',
  generatedAt: new Date().toISOString(),
  model: MODEL,
  endpoint: ENDPOINT,
  evaluation: {
    treatment: 'v0.5 mixed highest-leverage prompt + task context (max 3 candidates, top via rankCandidates)',
    baseline: 'v0.1 follow-up prompt, transcript only (max 1 candidate)',
    judge: 'same local Ollama model, blind, two orderings (normal + reversed), JSON scoring; pilot only',
    scenarioFile: relative(ROOT, SCENARIOS),
    criteria: 'expected value for current goal: goal/milestone progress, unblocking, risk, user value, effort',
  },
  summary: summaryOf(records),
  scenarios: records,
}

await mkdir(dirname(OUT), { recursive: true })
await writeFile(OUT, JSON.stringify(report, null, 2) + '\n')
console.log('\nSUMMARY', JSON.stringify(report.summary, null, 2))
console.log('report:', OUT)

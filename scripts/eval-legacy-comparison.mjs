#!/usr/bin/env node
/**
 * Length-comparable follow-up evaluation: v0.5 highest-leverage top pick vs
 * the v0.4 coverage-review advisor prompt (same task context, same candidate
 * count, detailed 1-3 sentence advice).
 *
 * This isolates the "leverage ranking" instruction from the older prompt's
 * specificity, which the original follow-up baseline lacked. Normal scenarios
 * are blind-judged in both orders with the same local Ollama model. Scenarios
 * tagged control=fallback-expected are not judged for a winner; they check
 * whether v0.5 produces the honest unscored fallback instead.
 *
 * Run: node scripts/eval-legacy-comparison.mjs [--limit N] [--controls]
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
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
const LEGACY_PROMPT = arg('--legacy-prompt', join(HERE, 'eval-legacy-advisor-prompt.txt'))
const OUT = arg('--out', join(ROOT, 'docs', 'evals', 'legacy-advisor-comparison.json'))
const LIMIT = arg('--limit', undefined)
const MAX_CHARS = 360
const CANDIDATES = 3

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
const scenarioUserContent = s => scenarioTaskContext(s) + '\n\n[User Message]\n' + s.lastUser + '\n\n[Assistant Response]\n' + s.lastAssistant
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
  const body = { model: MODEL, stream: false, think: false, messages, options: { temperature: 0, num_predict: numPredict } }
  if (format !== undefined) body.format = format
  const response = await fetch(ENDPOINT + '/api/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  })
  if (!response.ok) throw new Error('ollama HTTP ' + response.status + ': ' + (await response.text()).slice(0, 200))
  const data = await response.json()
  return {
    content: data.message?.content ?? '', durationMs: Date.now() - started,
    promptEvalCount: data.prompt_eval_count ?? null, evalCount: data.eval_count ?? null,
  }
}
function parseJudge(content) {
  const start = content.indexOf('{'), end = content.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('judge returned no JSON object')
  const data = JSON.parse(content.slice(start, end + 1))
  const raw = String(data.winner ?? '').trim().toLowerCase()
  const winner = raw === 'tie' || raw === 'draw' || raw === 'same' ? 'tie'
    : raw === '1' || raw === 'candidate 1' || raw === 'candidate1' ? '1'
      : raw === '2' || raw === 'candidate 2' || raw === 'candidate2' ? '2' : undefined
  if (winner === undefined) throw new Error('judge winner not understood: ' + JSON.stringify(data.winner))
  const num = v => typeof v === 'number' && Number.isFinite(v) ? v : null
  return { winner, score1: num(data.score1), score2: num(data.score2), confidence: num(data.confidence), reason: typeof data.reason === 'string' ? data.reason.slice(0, 500) : '' }
}
const pickTop = candidates => rankCandidates(candidates).filter(candidate => candidate.kind === 'proactive')[0] ?? null
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null

const allScenarios = JSON.parse(await readFile(SCENARIOS, 'utf8'))
const legacySystem = await readFile(LEGACY_PROMPT, 'utf8')
const filtered = has('--controls') ? allScenarios : allScenarios.filter(s => s.control === undefined)
const scenarios = LIMIT === undefined ? filtered : filtered.slice(0, Number(LIMIT))

const records = []
for (let i = 0; i < scenarios.length; i += 1) {
  const s = scenarios[i]
  console.log('[' + (i + 1) + '/' + scenarios.length + '] ' + s.id + (s.control ? ' [control]' : ''))
  const record = { id: s.id, title: s.title, control: s.control ?? null }
  try {
    const treatRes = await chat([
      { role: 'system', content: systemPrompt(MAX_CHARS, '简体中文', CANDIDATES, 'mixed') },
      { role: 'user', content: scenarioUserContent(s) },
    ], { numPredict: 700 })
    const legacyRes = await chat([
      { role: 'system', content: legacySystem },
      { role: 'user', content: scenarioUserContent(s) },
    ], { numPredict: 700 })

    const treatCandidates = finalCandidates(treatRes.content, CANDIDATES, MAX_CHARS, 'mixed')
    const legacyCandidates = finalCandidates(legacyRes.content, CANDIDATES, MAX_CHARS, 'mixed')
    const treatTop = pickTop(treatCandidates)
    const legacyTop = pickTop(legacyCandidates)
    record.treatmentRaw = treatRes.content
    record.legacyRaw = legacyRes.content
    record.treatmentCandidates = treatCandidates
    record.legacyCandidates = legacyCandidates
    record.treatmentTop = treatTop
    record.legacyTop = legacyTop
    record.treatmentFallback = Boolean(treatTop && isDirectionFallbackNote(treatTop))
    record.timings = { treatmentMs: treatRes.durationMs, legacyMs: legacyRes.durationMs }
    record.tokens = {
      treatmentPrompt: treatRes.promptEvalCount, treatmentOut: treatRes.evalCount,
      legacyPrompt: legacyRes.promptEvalCount, legacyOut: legacyRes.evalCount,
    }
    record.candidateChars = { treatment: treatTop?.text.length ?? null, legacy: legacyTop?.text.length ?? null }

    if (s.control) {
      records.push(record)
      console.log('  -> control; treatmentFallback=' + record.treatmentFallback)
      continue
    }
    if (treatTop === null || legacyTop === null) {
      record.verdict = 'invalid'
      record.error = 'missing candidate: treatment=' + (treatTop === null) + ' legacy=' + (legacyTop === null)
      records.push(record)
      continue
    }
    const judge1 = parseJudge((await chat([
      { role: 'user', content: judgeUserContent(s, treatTop.text, legacyTop.text) },
    ], { numPredict: 500, format: 'json' })).content)
    const judge2 = parseJudge((await chat([
      { role: 'user', content: judgeUserContent(s, legacyTop.text, treatTop.text) },
    ], { numPredict: 500, format: 'json' })).content)
    const ours1 = judge1.winner === '1', ours2 = judge2.winner === '2'
    record.verdict = (ours1 && ours2) ? 'nextup'
      : (!ours1 && judge1.winner !== 'tie' && !ours2 && judge2.winner !== 'tie') ? 'legacy' : 'tie'
    record.judge = { normal: judge1, reversed: judge2 }
    record.scores = {
      nextup: [judge1.score1, judge2.score2].filter(Number.isFinite),
      legacy: [judge1.score2, judge2.score1].filter(Number.isFinite),
    }
  } catch (error) {
    record.verdict = 'invalid'
    record.error = error instanceof Error ? error.message : String(error)
  }
  records.push(record)
  console.log('  ->', record.verdict, record.treatmentTop?.text?.slice(0, 80) ?? record.error ?? '')
}

const normal = records.filter(r => !r.control)
const valid = normal.filter(r => r.verdict !== 'invalid')
const wins = valid.filter(r => r.verdict === 'nextup').length
const losses = valid.filter(r => r.verdict === 'legacy').length
const ties = valid.filter(r => r.verdict === 'tie').length
const decided = wins + losses
const report = {
  kind: 'nextup-legacy-advisor-comparison',
  generatedAt: new Date().toISOString(), model: MODEL, endpoint: ENDPOINT,
  protocol: {
    treatment: 'v0.5 mixed highest-leverage prompt + task context',
    legacy: 'v0.4 coverage-review mixed prompt + same task context; same 3-candidate shape and 1-3 sentence detail requirement',
    judge: 'same local Ollama model; blind; both label orders; wins only if both agree; normal scenarios only',
    controls: 'control=fallback-expected scenarios check whether v0.5 returns the honest unscored fallback instead of a fake improvement; they are excluded from the win rate',
  },
  summary: {
    scenarios: normal.length, valid: valid.length, wins, losses, ties,
    winRateDecided: decided ? wins / decided : null,
    meanNextupScore: mean(valid.flatMap(r => r.scores?.nextup ?? [])),
    meanLegacyScore: mean(valid.flatMap(r => r.scores?.legacy ?? [])),
    meanTreatmentChars: mean(valid.map(r => r.candidateChars?.treatment).filter(Number.isFinite)),
    meanLegacyChars: mean(valid.map(r => r.candidateChars?.legacy).filter(Number.isFinite)),
    meanTreatmentMs: mean(valid.map(r => r.timings?.treatmentMs).filter(Number.isFinite)),
    meanLegacyMs: mean(valid.map(r => r.timings?.legacyMs).filter(Number.isFinite)),
    meanTreatmentPromptTokens: mean(valid.map(r => r.tokens?.treatmentPrompt).filter(Number.isFinite)),
    meanLegacyPromptTokens: mean(valid.map(r => r.tokens?.legacyPrompt).filter(Number.isFinite)),
    controls: records.filter(r => r.control).length,
    controlFallbacks: records.filter(r => r.control && r.treatmentFallback).length,
  },
  scenarios: records,
}
await mkdir(dirname(OUT), { recursive: true })
await writeFile(OUT, JSON.stringify(report, null, 2) + '\n')
console.log('\nSUMMARY', JSON.stringify(report.summary, null, 2))
console.log('report:', OUT)

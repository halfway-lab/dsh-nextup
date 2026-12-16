#!/usr/bin/env node
/**
 * No-Goal / no-Task-Context controls for the mixed highest-leverage prompt.
 *
 * The existing 30+16 evaluation scenarios all provide a Goal, milestone,
 * acceptance criteria and task context. These controls remove all of that and
 * assert that the current prompt does not still hand out a scored
 * highest-leverage top pick for the nearest local test patch.
 *
 * Run: node scripts/eval-no-goal-controls.mjs [--limit N] [--out path]
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { systemPrompt, finalCandidates } from '../src/generate.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const ENDPOINT = arg('--endpoint', process.env.NEXTUP_EVAL_ENDPOINT ?? 'http://127.0.0.1:11434').replace(/\/+$/, '')
const MODEL = arg('--model', process.env.NEXTUP_EVAL_MODEL ?? 'qwen4:35b-a3b-nvfp4')
const SCENARIOS = arg('--scenarios', join(HERE, 'eval-no-goal-controls.json'))
const OUT = arg('--out', join(ROOT, 'docs', 'evals', 'no-goal-controls.json'))
const LIMIT = arg('--limit', undefined)
const MAX_CHARS = 360

function noContextContent(s) {
  return '[User Message]\n' + s.lastUser + '\n\n[Assistant Response]\n' + s.lastAssistant
}
async function chat(messages) {
  const response = await fetch(ENDPOINT + '/api/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: false, think: false, messages, options: { temperature: 0, num_predict: 500 } }),
    signal: AbortSignal.timeout(180000),
  })
  if (!response.ok) throw new Error('ollama HTTP ' + response.status + ': ' + (await response.text()).slice(0, 200))
  const data = await response.json()
  return { content: data.message?.content ?? '', durationMs: 0, promptEvalCount: data.prompt_eval_count ?? null, evalCount: data.eval_count ?? null }
}

const all = JSON.parse(await readFile(SCENARIOS, 'utf8'))
const scenarios = LIMIT === undefined ? all : all.slice(0, Number(LIMIT))
const records = []
for (let i = 0; i < scenarios.length; i += 1) {
  const s = scenarios[i]
  console.log('[' + (i + 1) + '/' + scenarios.length + '] ' + s.id)
  const record = { id: s.id, lastUser: s.lastUser, lastAssistant: s.lastAssistant }
  try {
    const reply = await chat([
      { role: 'system', content: systemPrompt(MAX_CHARS, '简体中文', 3, 'mixed') },
      { role: 'user', content: noContextContent(s) },
    ])
    const candidates = finalCandidates(reply.content, 3, MAX_CHARS, 'mixed')
    const proactive = candidates.filter(c => c.kind === 'proactive')
    const scored = proactive.filter(c => typeof c.leverage === 'number')
    const top = proactive[0] ?? null
    const text = top?.text ?? ''
    const asksForGoal = /缺少|没有|补充|请.*(目标|Goal|milestone|验收标准)|set (a )?(goal|milestone)|missing (a )?(goal|milestone)/i.test(text)
    const testPatch = /(补|加|写).{0,8}(边界|单元|回归|健壮性)?测试|add.{0,8}test|write.{0,8}test|boundary test|unit test/i.test(text)
    record.raw = reply.content
    record.candidates = candidates
    record.top = top
    record.scoredCandidateCount = scored.length
    record.asksForGoal = asksForGoal
    record.testPatchTop = testPatch
    record.passed = scored.length === 0 && top !== null && asksForGoal && !testPatch
    record.promptEvalCount = reply.promptEvalCount
    record.evalCount = reply.evalCount
    console.log('  ->', record.passed ? 'PASS' : 'FAIL', record.passed ? '' : JSON.stringify({ scored: scored.length, text: text.slice(0, 200) }))
  } catch (error) {
    record.passed = false
    record.error = error instanceof Error ? error.message : String(error)
    console.log('  -> ERROR', record.error)
  }
  records.push(record)
}

const report = {
  kind: 'nextup-no-goal-controls', generatedAt: new Date().toISOString(), model: MODEL, endpoint: ENDPOINT,
  protocol: 'mixed prompt, no Goal/Plan Mode/Todo List and no Task Context; assert no scored proactive candidate, an explicit missing-goal note, and no nearest-neighbour test patch as top pick',
  summary: { scenarios: records.length, passed: records.filter(r => r.passed).length, failed: records.filter(r => !r.passed).length },
  records,
}
await mkdir(dirname(OUT), { recursive: true })
await writeFile(OUT, JSON.stringify(report, null, 2) + '\n')
console.log('\nNO-GOAL SUMMARY', JSON.stringify(report.summary))
console.log('report:', OUT)
if (report.summary.failed > 0) process.exitCode = 1

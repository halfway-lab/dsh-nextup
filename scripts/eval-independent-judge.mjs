#!/usr/bin/env node
/**
 * Prepare a blind prompt for an independent (different model family) judge
 * from the local pilot report and score its JSON verdict.
 *
 * Usage:
 *   node scripts/eval-independent-judge.mjs prepare --out /tmp/judge-prompt.txt --map /tmp/judge-map.json
 *   node scripts/eval-independent-judge.mjs score --verdict /tmp/judge-verdict.json --out docs/evals/independent-judge-verdict.json
 *
 * The blind order alternates by scenario index so half of the pairs put the
 * treatment first and half put the baseline first.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const mode = args[0]
const arg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const offset = Number(arg('--offset', '0'))
const pilotPath = resolve(arg('--pilot', join(root, 'docs', 'evals', 'highest-leverage-pilot.json')))
const scenariosPath = resolve(arg('--scenarios', join(root, 'scripts', 'eval-highest-leverage-scenarios.json')))
const pilot = JSON.parse(await readFile(pilotPath, 'utf8'))
const scenarios = JSON.parse(await readFile(scenariosPath, 'utf8'))
const byId = new Map(scenarios.map(s => [s.id, s]))

function contextOf(s) {
  return [
    '[Task Context]',
    ...(s.title ? ['Title: ' + s.title] : []),
    ...(s.goal ? ['Goal: ' + s.goal] : []),
    ...(s.milestone ? ['Current milestone: ' + s.milestone] : []),
    ...(s.acceptanceCriteria ? ['Acceptance criteria: ' + s.acceptanceCriteria] : []),
    ...(s.openSubtasks?.length ? ['Unfinished subtasks:', ...s.openSubtasks.map(x => '- ' + x)] : []),
    ...(Number.isInteger(s.todoDone) ? ['Todo progress: ' + s.todoDone + '/' + s.todoTotal + ' completed'] : []),
    ...(Number.isInteger(s.progress) ? ['Board progress: ' + s.progress + '%'] : []),
    '[User Message]',
    s.lastUser,
    '[Assistant Response]',
    s.lastAssistant,
  ].join('\n')
}

function mappingFor(index, id) {
  const flip = (index + offset) % 2 === 1
  return { id, first: flip ? 'baseline' : 'nextup', second: flip ? 'nextup' : 'baseline' }
}
const judgedScenarios = pilot.scenarios.filter(scenario => scenario.control == null)
const baselineTopOf = scenario => scenario.baselineTop ?? scenario.legacyTop
const mapping = judgedScenarios.map((scenario, index) => mappingFor(index, scenario.id))

if (mode === 'prepare') {
  const header = [
    '你是一个独立、公正的「下一步投资价值」盲评员。',
    '',
    '下面每个案例都给出当前目标/里程碑/验收标准/待办进度/最近对话，以及两个匿名候选的下一步建议（A 与 B）。',
    '请判断只哪条更值得现在投入（expected value），而不是哪条更长、更安全或更好听。',
    '判断维度：推进当前目标/里程碑、解除阻塞、重大风险/返工、可验证的完成标准、投入成本。',
    '低优先级的边缘健壮性补测不应仅因为正确就排在更高价值动作之前。请忽略 A/B 的位置。',
    '',
    '评分锚点：9-10 = 直接推进关键里程碑或解除关键阻塞；7-8 = 明确有用、可执行；4-6 = 一般；0-3 = 低价值/重复/空泛。',
    '请逐个案例只输出 JSON；千万不要读取任何其他文件或搜索外部信息。允许把最终结果写到给定的输出文件。',
    'JSON 形如：{"cases":[{"id":"evaluation-gap","winner":"A","scoreA":8,"scoreB":3,"confidence":85,"reason":"..."}]}',
    'winner 必须是 A、B 或 tie；scoreA/scoreB 是 0-10 的数字；confidence 是 0-100。',
    '',
  ].join('\n')
  const blocks = judgedScenarios.map((scenario, index) => {
    const s = byId.get(scenario.id)
    const a = mapping[index].first === 'nextup' ? scenario.treatmentTop.text : baselineTopOf(scenario).text
    const b = mapping[index].second === 'nextup' ? scenario.treatmentTop.text : baselineTopOf(scenario).text
    return [
      '===== 案例 ' + String(index + 1) + ' (id: ' + scenario.id + ') =====',
      contextOf(s),
      '',
      'Candidate A: ' + a,
      'Candidate B: ' + b,
      '',
    ].join('\n')
  })
  const prompt = header + '\n' + blocks.join('\n')
  const out = arg('--out', '/tmp/nextup-independent-judge-prompt.txt')
  const mapOut = arg('--map', '/tmp/nextup-independent-judge-map.json')
  await writeFile(resolve(out), prompt)
  await writeFile(resolve(mapOut), JSON.stringify({ promptHash: createHash('sha256').update(prompt).digest('hex'), mapping }, null, 2) + '\n')
  console.log('prompt chars', prompt.length, '->', out)
} else if (mode === 'score') {
  const verdict = JSON.parse(await readFile(resolve(arg('--verdict')), 'utf8'))
  const cases = Array.isArray(verdict) ? verdict : verdict.cases
  if (!Array.isArray(cases)) throw new Error('verdict JSON must have a cases array')
  const caseById = new Map(cases.map(item => [item.id, item]))
  const results = judgedScenarios.map((scenario, index) => {
    const answer = caseById.get(scenario.id)
    const map = mapping[index]
    const winner = String(answer?.winner ?? '').toUpperCase()
    const ours = winner === (map.first === 'nextup' ? 'A' : 'B')
    const theirs = winner === (map.first === 'baseline' ? 'A' : 'B')
    const mapped = ours ? 'nextup' : theirs ? 'baseline' : 'tie'
    const scoreOf = label => {
      const n = label === 'A' ? answer?.scoreA : answer?.scoreB
      return typeof n === 'number' && Number.isFinite(n) ? n : null
    }
    const nextupLabel = map.first === 'nextup' ? 'A' : 'B'
    const baselineLabel = map.first === 'baseline' ? 'A' : 'B'
    return { id: scenario.id, verdict: mapped, scoreNextup: scoreOf(nextupLabel), scoreBaseline: scoreOf(baselineLabel), reason: answer?.reason ?? '', confidence: answer?.confidence ?? null }
  })
  const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
  const valid = results.filter(r => r.verdict !== 'tie' || (r.scoreNextup !== null && r.scoreBaseline !== null))
  const summary = {
    valid: valid.length,
    wins: results.filter(r => r.verdict === 'nextup').length,
    losses: results.filter(r => r.verdict === 'baseline').length,
    ties: results.filter(r => r.verdict === 'tie').length,
    meanNextupScore: mean(results.map(r => r.scoreNextup).filter(Number.isFinite)),
    meanBaselineScore: mean(results.map(r => r.scoreBaseline).filter(Number.isFinite)),
  }
  const promptPath = arg('--prompt', undefined)
  const promptHash = promptPath === undefined ? undefined
    : createHash('sha256').update(await readFile(resolve(promptPath), 'utf8')).digest('hex')
  const report = {
    kind: 'nextup-independent-judge-verdict',
    generatedAt: new Date().toISOString(),
    judge: arg('--judge', 'deepseek-account/deepseek-flash'),
    promptHash: promptHash ?? 'unknown',
    mapping,
    summary,
    results,
  }
  const out = arg('--out', join(root, 'docs', 'evals', 'independent-judge-verdict.json'))
  await writeFile(resolve(out), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(summary, null, 2))
  console.log('verdict report:', out)
} else {
  console.error('usage: node scripts/eval-independent-judge.mjs prepare|score ...')
  process.exit(2)
}

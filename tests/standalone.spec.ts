import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { buildStandalonePrompt, frameFeedbackCalibration, parseStandaloneCandidates } from '../src/standalone.ts'
import { systemPrompt } from '../src/prompt.ts'
import { summarizeNextUpFeedback } from '../src/feedback.ts'
import { appendProgressObservation } from '../src/progress-ledger.ts'
import { buildExposureRecords } from '../src/exposure.ts'
import type { NextUpFeedbackRecord } from '../src/domain.ts'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const CLI = join(ROOT, 'scripts/nextup-cli.mjs')
const MCP = join(ROOT, 'scripts/nextup-mcp.mjs')
const runFile = promisify(execFile)

const snapshot = {
  transcript: [
    { role: 'user' as const, text: '修一下这个 bug' },
    { role: 'assistant' as const, text: '修好了，测试通过。' },
  ],
  taskContext: {
    title: '结算修复',
    goal: '让结算路径可用',
    milestone: '修复阻断缺陷',
    acceptanceCriteria: '重放场景通过',
    openSubtasks: ['重放结算场景'],
    todoDone: 1,
    todoTotal: 3,
    progress: 40,
  },
  context: {
    goal: { objective: '让结算路径可用', phase: 'active' },
    planActive: false,
    todos: [{ content: '重放结算场景', status: 'in_progress' as const }],
  },
}

const feedback: NextUpFeedbackRecord[] = [
  { version: 1, sessionId: 's', turn: 1, baseSeq: 1, signal: 'worth_it', candidateIndex: 0, candidateText: 'x', kind: 'proactive', category: 'correctness', leverage: 95, createdAt: 1 },
  { version: 1, sessionId: 's', turn: 1, baseSeq: 1, signal: 'not_worth_it', candidateIndex: 1, candidateText: 'y', kind: 'proactive', category: 'tests', leverage: 60, createdAt: 2 },
  { version: 1, sessionId: 's', turn: 1, baseSeq: 1, signal: 'accepted', candidateIndex: 0, candidateText: 'x', kind: 'proactive', category: 'correctness', leverage: 95, createdAt: 3 },
]

describe('DSH-free standalone snapshot prompt', () => {
  it('builds the host system prompt and frames transcript, Goal context, Task Context and calibration', () => {
    const exposure = buildExposureRecords('s', { version: 2, turn: 1, baseSeq: 1, acceptKey: 'Tab', suggestions: [
      { text: 'x', truncated: false, kind: 'proactive', category: 'correctness', leverage: 95 },
      { text: 'y', truncated: false, kind: 'proactive', category: 'tests', leverage: 60 },
    ] }, 4)
    const built = buildStandalonePrompt({ ...snapshot, feedback, exposure })
    expect(built.language).toBe('简体中文')
    expect(built.mode).toBe('mixed')
    expect(built.system).toBe(systemPrompt(360, '简体中文', 3, 'mixed'))
    expect(built.user).toContain('[Goal]\n让结算路径可用 (phase: active)')
    expect(built.user).toContain('[Task Context]\nTitle: 结算修复\nGoal: 让结算路径可用\nCurrent milestone: 修复阻断缺陷')
    expect(built.user).toContain('Todo progress: 1/3 completed')
    expect(built.user).toContain('[User Message]\n修一下这个 bug')
    expect(built.user).toContain('[Assistant Response]\n修好了，测试通过。')
    expect(built.user).toContain('[Feedback Calibration]')
    expect(built.user).toContain('rows: 3; suggestion groups: 1')
    expect(built.user).toContain('accepted=1, dismissed=0, worth_it=1, not_worth_it=1')
    expect(built.user).toContain('explicit worth_it: 1/2 (50%)')
    expect(built.user).toContain('90-100: 1/1')
    expect(built.user).toContain('accepted candidate signals by leverage bucket: 90-100: 1')
    expect(built.user).toContain('accepted displayed candidate ranks (0=top): 0: 1')
    expect(built.feedbackSummary?.bySignal.accepted).toBe(1)
    expect(built.feedbackSummary?.exposure).toMatchObject({ accepted: 1, exposed: 2, acceptedRate: 0.5 })
    expect(built.user).toContain('accepted/exposed: 1/2 (50%)')
    expect(built.user).toContain('accepted/exposed by leverage bucket: 40-69: 0/1, 90-100: 1/1')
    expect(built.user).toContain('accepted/exposed by category: correctness: 1/1, tests: 0/1')
  })

  it('allows an explicit language override and keeps zero feedback out of the prompt', () => {
    const built = buildStandalonePrompt({ ...snapshot, language: 'English', feedback: [] })
    expect(built.language).toBe('English')
    expect(built.system).toContain('Language: English')
    expect(built.user).not.toContain('[Feedback Calibration]')
    expect(built.feedbackSummary?.rows).toBe(0)
    expect(frameFeedbackCalibration(built.feedbackSummary!)).toBeUndefined()
  })

  it('adds a validated Board Progress block from a standalone ledger in mixed mode only', () => {
    const first = appendProgressObservation(undefined, 'standalone-progress', {
      title: 'Ship the standalone ledger', milestone: 'Record the first snapshot',
      openSubtasks: ['Add parser'], todoDone: 1, todoTotal: 2, progress: 50,
    }, 1)!
    const ledger = appendProgressObservation(first, 'standalone-progress', {
      title: 'Ship the standalone ledger', milestone: 'Feed the delta into the prompt',
      openSubtasks: ['Add test'], todoDone: 2, todoTotal: 2, progress: 75,
    }, 2)!
    const built = buildStandalonePrompt({ ...snapshot, progressLedger: ledger })
    expect(built.progressLedger).toEqual(ledger)
    expect(built.user).toContain('[Board Progress]')
    expect(built.user).toContain('Board progress: 50% → 75%')
    expect(built.user).toContain('no longer open: "Add parser"')
    expect(built.user).toContain('newly open: "Add test"')
    const followup = buildStandalonePrompt({ ...snapshot, progressLedger: ledger, mode: 'followup' })
    expect(followup.user).not.toContain('[Board Progress]')
    expect(() => buildStandalonePrompt({ ...snapshot, progressLedger: { version: 1 } }))
      .toThrow('snapshot.progressLedger is not a valid progress ledger')
  })

  it('uses the shared suggestionLanguage when language is auto', () => {
    const built = buildStandalonePrompt({
      transcript: [
        { role: 'user', text: '把测试跑一下' },
        { role: 'assistant', text: '测试通过' },
        { role: 'user', text: 'run the build' },
      ],
    })
    expect(built.language).toBe('简体中文')
  })

  it('parses standalone candidates with the same mixed-mode parser', () => {
    expect(parseStandaloneCandidates('A[correctness][L95]: fix the path\nF: continue', {
      maxCandidates: 3, maxSuggestionChars: 360, mode: 'mixed',
    })).toEqual([
      { text: 'fix the path', truncated: false, kind: 'proactive', category: 'correctness', leverage: 95 },
      { text: 'continue', truncated: false, kind: 'followup' },
    ])
  })

  it('rejects malformed standalone snapshot inputs with a clear error', () => {
    expect(() => buildStandalonePrompt({ transcript: [] })).toThrow('snapshot.transcript must be a non-empty array')
    expect(() => buildStandalonePrompt({ transcript: [{ role: 'user', text: 'ok' }], maxCandidates: 6 })).toThrow('maxCandidates must be an integer between 1 and 5')
  })
})

describe('DSH-free standalone adapter', () => {
  it('CLI prompt reads a snapshot from stdin and emits the same prompt', () => {
    const stdout = execFileSync(process.execPath, [CLI, 'prompt'], {
      cwd: ROOT, encoding: 'utf8', input: JSON.stringify(snapshot), maxBuffer: 4 * 1024 * 1024,
    })
    const built = JSON.parse(stdout)
    expect(built.system).toBe(systemPrompt(360, '简体中文', 3, 'mixed'))
    expect(built.user).toContain('[Task Context]\nTitle: 结算修复')
  })

  it('CLI parse emits parsed then ranked candidates', () => {
    const stdout = execFileSync(process.execPath, [CLI, 'parse', '--mode', 'mixed'], {
      cwd: ROOT, encoding: 'utf8', input: 'A[tests][L20]: add a test\nA[correctness][L90]: fix the crash', maxBuffer: 4 * 1024 * 1024,
    })
    const out = JSON.parse(stdout)
    expect(out.candidates.map((candidate: { text: string }) => candidate.text)).toEqual(['add a test', 'fix the crash'])
    expect(out.ranked.map((candidate: { text: string }) => candidate.text)).toEqual(['fix the crash', 'add a test'])
  })

  it('CLI suggest works against an OpenAI-compatible endpoint and returns parsed candidates', async () => {
    const requests: Array<Record<string, unknown>> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        requests.push(JSON.parse(body) as Record<string, unknown>)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { content: 'A[correctness][L92]: fix the blocking path\nF: continue' } }],
          usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
        }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('unexpected server address')
    const inputPath = join(await mkdtemp(join(tmpdir(), 'nextup-cli-test-')), 'snapshot.json')
    await writeFile(inputPath, JSON.stringify(snapshot))
    try {
      const { stdout } = await runFile(process.execPath, [
        CLI, 'suggest', '--input', inputPath, '--model', 'test-model',
        '--base-url', 'http://127.0.0.1:' + address.port + '/v1',
      ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
      const out = JSON.parse(stdout)
      expect(out.candidates).toHaveLength(2)
      expect(out.candidates[0].leverage).toBe(92)
      expect(out.ranked[0].text).toBe('fix the blocking path')
      expect(requests).toHaveLength(1)
      expect(requests[0]?.model).toBe('test-model')
      const messages = requests[0]?.messages as Array<{ role: string; content: string }>
      expect(messages[0]?.role).toBe('system')
      expect(messages[0]?.content).toContain('最高杠杆')
      expect(messages[1]?.content).toContain('[Task Context]')
    } finally {
      server.close()
      await rm(join(inputPath, '..'), { recursive: true, force: true })
    }
  })

  it('MCP server initializes, lists both tools, and returns the same prompt from nextup_prompt', async () => {
    const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ['pipe', 'pipe', 'ignore'] })
    const lines = createInterface({ input: child.stdout })
    const next = lines[Symbol.asyncIterator]()
    const send = (message: unknown) => { child.stdin.write(JSON.stringify(message) + '\n') }
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })
      const initialized = JSON.parse(String((await next.next()).value))
      expect(initialized.result.protocolVersion).toBe('2025-06-18')
      expect(initialized.result.serverInfo.name).toBe('nextup-standalone')
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const listed = JSON.parse(String((await next.next()).value))
      expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['nextup_prompt', 'nextup_suggest'])
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nextup_prompt', arguments: { snapshot } } })
      const called = JSON.parse(String((await next.next()).value))
      const payload = JSON.parse(called.result.content[0].text)
      expect(payload.system).toBe(buildStandalonePrompt(snapshot).system)
      expect(payload.user).toContain('[Task Context]\nTitle: 结算修复')
      expect(called.result.isError).toBeUndefined()
    } finally {
      child.stdin.end()
      child.kill()
    }
  })

  it('can import and build prompts in a temp src copy with only zod, no @deepseek-ai packages', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'nextup-dsh-free-'))
    try {
      await cp(join(ROOT, 'src'), join(temp, 'src'), { recursive: true })
      await cp(join(ROOT, 'node_modules', 'zod'), join(temp, 'node_modules', 'zod'), { recursive: true })
      const script = "import(" + JSON.stringify(pathToFileURL(join(temp, 'src', 'standalone.ts')).href) + ").then(m => console.log(typeof m.buildStandalonePrompt))"
      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: temp, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' }, timeout: 30000,
      })
      expect(stdout.trim()).toBe('function')
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })
})


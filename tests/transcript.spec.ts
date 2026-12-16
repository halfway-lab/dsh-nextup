/**
 * The host-only `nextUpTranscript` fold.
 *
 * `dsh >= 0.2.0` prohibits new synchronous reads of Session event history, so
 * the plugin maintains the transcript it feeds the auxiliary call as projection
 * state built from newly committed events. These tests pin the properties that
 * make that substitution safe:
 *
 * - the fold is a pure transition that returns the SAME reference for events it
 *   does not retain (the projection drive's `Object.is` gate depends on it);
 * - only genuine user input and assistant text are retained (harness-injected
 *   context is dropped, exactly as the previous log scan dropped it);
 * - the retained window is bounded, so a long session does not accumulate;
 * - NO session event carries a suggestion any more. The durable value lives in
 *   the plugin's own storage domain, so the fold leaves `lastSuggestedTurn` at
 *   its initial `-1` no matter what the log contains.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  applyTranscriptProjection, CONTEXT_GOAL_MAX_CHARS, CONTEXT_TODO_MAX_CHARS, CONTEXT_TODO_MAX_ITEMS,
  EMPTY_TRANSCRIPT_STATE, TRANSCRIPT_RETAINED_TURNS, withholdOnUnclosedQuote,
} from '../src/transcript.ts'
import { buildTranscript } from '../src/generate.ts'
import {
  redactSecretsWithStatus, SECRET_TOKEN_PLACEHOLDER, TEXT_WITHHELD, TOOL_DETAIL_WITHHELD,
} from '../src/sanitize.ts'
import { createFixtureSession } from './storage.ts'

let ctx: Context

beforeEach(() => {
  ctx = new Context()
})

afterEach(async () => {
  await ctx.fiber.dispose()
})

/** Independent in-memory Session: 0.3.0 removed `Session.create`. */
function makeSession(id: string): Promise<Session> {
  return createFixtureSession(ctx, SessionId(id))
}

/** Fold one session's committed events into the transcript state. */
function fold(session: Session) {
  return session.snapshotEvents().reduce(applyTranscriptProjection, EMPTY_TRANSCRIPT_STATE)
}

/** Append one completed turn carrying a real user prompt and an assistant answer. */
function appendTurn(session: Session, turn: number, user: string, assistant: string): void {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: user }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn, step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: assistant }],
      source: { provider: 'main', model: 'main-model' },
    }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

describe('applyTranscriptProjection', () => {
  it('returns the same reference for an event it does not retain', async () => {
    const session = await makeSession('unretained')
    session.append('turn/start', { turn: 1 })
    const state = fold(session)
    // A request/header carries no transcript text; the drive's Object.is gate
    // relies on the fold returning the very same reference.
    const event = {
      type: 'request/header',
      seq: 9,
      data: { header: { config: { provider: 'p', model: 'm' } }, reason: 'initial' },
    } as unknown as SessionEvent
    expect(applyTranscriptProjection(state, event)).toBe(state)
  })

  it('records the newest completed turn and its start boundary', async () => {
    const session = await makeSession('boundaries')
    appendTurn(session, 1, '第一问', '第一答')
    appendTurn(session, 2, '第二问', '第二答')
    const state = fold(session)
    expect(state.lastCompletedTurn).toBe(2)
    expect(state.turnStarts.map(entry => entry.turn)).toEqual([1, 2])
  })

  it('drops turn-start rows older than the retained window', async () => {
    const session = await makeSession('trim-starts')
    for (let turn = 1; turn <= TRANSCRIPT_RETAINED_TURNS + 3; turn++) {
      session.append('turn/start', { turn })
    }
    const state = fold(session)
    expect(state.turnStarts.length).toBeLessThanOrEqual(TRANSCRIPT_RETAINED_TURNS + 1)
    // The newest boundary always survives the trim.
    expect(state.turnStarts[state.turnStarts.length - 1]?.turn).toBe(TRANSCRIPT_RETAINED_TURNS + 3)
  })

  it('bounds retained entries as turns age out', async () => {
    const session = await makeSession('bounded')
    for (let turn = 1; turn <= TRANSCRIPT_RETAINED_TURNS + 4; turn++) {
      appendTurn(session, turn, `问题${turn}`, `回答${turn}`)
    }
    const state = fold(session)
    // Two entries per turn, never more than the retained window's worth.
    expect(state.entries.length).toBeLessThanOrEqual(TRANSCRIPT_RETAINED_TURNS * 2)
    // The newest turn is always retained.
    expect(state.entries.some(entry => entry.text === `回答${TRANSCRIPT_RETAINED_TURNS + 4}`)).toBe(true)
  })

  it('excludes harness-injected user context from the retained entries', async () => {
    const session = await makeSession('injected')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `<system-reminder>${'x'.repeat(5000)}</system-reminder>` }],
      source: { kind: 'agent-instructions', form: 'instructions', baseline: true },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Runtime snapshot …' }],
      source: { kind: 'nextup', plugin: 'test-fixture', form: 'transcript' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '真正的问题' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const state = fold(session)
    expect(state.entries.map(entry => entry.text)).toEqual(['真正的问题'])
  })

  it('redacts secrets at fold time, so retained state never holds them', async () => {
    const session = await makeSession('redacted')
    const secret = 'sk-' + 'abcdefghijklmnopqrstuvwxyz012345'
    appendTurn(session, 1, `key is ${secret}`, 'noted')
    const state = fold(session)
    const retained = state.entries.map(entry => entry.text).join('\n')
    expect(retained).not.toContain(secret)
    // `redactSecrets` substitutes its own marker; the raw secret is gone.
    expect(retained).toContain('<secret-token>')
  })

  it('keeps every unclosedQuote decision inside the shared helper used by both paths', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../src/transcript.ts', import.meta.url), 'utf8')
    const sanitizeSource = await readFile(new URL('../src/sanitize.ts', import.meta.url), 'utf8')

    const stripCommentsAndStrings = (input: string): string => {
      let out = ''
      let index = 0
      while (index < input.length) {
        const char = input[index]
        const next = input[index + 1]
        if (char === '/' && next === '/') {
          while (index < input.length && input[index] !== '\n') {
            out += ' '
            index += 1
          }
          continue
        }
        if (char === '/' && next === '*') {
          out += '  '
          index += 2
          while (index < input.length && !(input[index] === '*' && input[index + 1] === '/')) {
            out += input[index] === '\n' ? '\n' : ' '
            index += 1
          }
          if (index < input.length) {
            out += '  '
            index += 2
          }
          continue
        }
        if (char === "'" || char === '"' || char === '`') {
          const quote = char
          out += quote
          index += 1
          while (index < input.length) {
            const current = input[index]
            if (current === '\\') {
              out += '  '
              index += 2
              continue
            }
            if (current === quote) {
              out += quote
              index += 1
              break
            }
            out += current === '\n' ? '\n' : ' '
            index += 1
          }
          continue
        }
        out += char
        index += 1
      }
      return out
    }

    const functionBody = (code: string, name: string): string => {
      const header = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(code)
      if (header === null) throw new Error(`function ${name} not found`)
      const paramsOpen = code.indexOf('(', header.index)
      let paramsDepth = 0
      let paramsClose = -1
      for (let index = paramsOpen; index < code.length; index += 1) {
        if (code[index] === '(') paramsDepth += 1
        else if (code[index] === ')') {
          paramsDepth -= 1
          if (paramsDepth === 0) {
            paramsClose = index
            break
          }
        }
      }
      if (paramsClose === -1) throw new Error(`function ${name} has unclosed parameters`)
      const open = code.indexOf('{', paramsClose)
      if (open === -1) throw new Error(`function ${name} has no body`)
      let depth = 0
      for (let index = open; index < code.length; index += 1) {
        if (code[index] === '{') depth += 1
        else if (code[index] === '}') {
          depth -= 1
          if (depth === 0) return code.slice(open, index + 1)
        }
      }
      throw new Error(`function ${name} has an unclosed body`)
    }

    const code = stripCommentsAndStrings(source)
    const helper = functionBody(sanitizeSource, 'withholdOnUnclosedQuote')
    expect(helper).toMatch(/\bunclosedQuote\b/)
    expect(code).not.toMatch(/\bunclosedQuote\b/)
    expect(functionBody(code, 'retainedEntry')).toMatch(/\bwithholdOnUnclosedQuote\s*\(/)
    expect(functionBody(code, 'toolDetail')).toMatch(/\bwithholdOnUnclosedQuote\s*\(/)
  })

  it('withholdOnUnclosedQuote redacts closed credentials and replaces unclosed ones with the caller placeholder', () => {
    expect(withholdOnUnclosedQuote('export DB_PASSWORD="closed secret"', TEXT_WITHHELD))
      .toBe('export DB_PASSWORD=<secret-token>')
    expect(withholdOnUnclosedQuote('export DB_PASSWORD="closed secret"\necho ready', TOOL_DETAIL_WITHHELD))
      .toBe('export DB_PASSWORD=<secret-token>\necho ready')
    const multilineEcho = 'echo "a\nb"'
    expect(withholdOnUnclosedQuote(multilineEcho, TEXT_WITHHELD)).toBe(multilineEcho)
    expect(withholdOnUnclosedQuote(multilineEcho, TOOL_DETAIL_WITHHELD)).toBe(multilineEcho)
    expect(withholdOnUnclosedQuote('export DB_PASSWORD="a\nb"\necho "c\nd"', TEXT_WITHHELD))
      .toBe('export DB_PASSWORD=<secret-token>\necho "c\nd"')
    // Truly multiline (real newline characters inside paired quotes): the
    // redactor must not classify quote-internal newlines as an unclosed quote.
    const multilineCommand = [
      'export DB_PASSWORD="first line',
      'second line"',
      'echo "echo-line-one',
      'echo-line-two"',
    ].join('\n')
    const multilineStatus = redactSecretsWithStatus(multilineCommand)
    expect(multilineStatus.unclosedQuote).toBe(false)
    expect(multilineStatus.text)
      .toBe('export DB_PASSWORD=<secret-token>\necho "echo-line-one\necho-line-two"')
    expect(multilineStatus.text).toContain(SECRET_TOKEN_PLACEHOLDER)
    expect(multilineStatus.text).not.toContain('first line')
    expect(multilineStatus.text).not.toContain('second line')
    expect(withholdOnUnclosedQuote(multilineCommand, TEXT_WITHHELD)).toBe(multilineStatus.text)
    expect(withholdOnUnclosedQuote(multilineCommand, TEXT_WITHHELD)).not.toBe(TEXT_WITHHELD)
    expect(withholdOnUnclosedQuote('export DB_PASSWORD="open secret\necho ready', TEXT_WITHHELD))
      .toBe(TEXT_WITHHELD)
    expect(withholdOnUnclosedQuote("export API_TOKEN='open secret", TOOL_DETAIL_WITHHELD))
      .toBe(TOOL_DETAIL_WITHHELD)
    expect(withholdOnUnclosedQuote('plain text', TEXT_WITHHELD)).toBe('plain text')
  })

  it('withholds truly multiline unclosed credential quotes with TEXT_WITHHELD', () => {
    const unclosedCommand = [
      'export DB_PASSWORD="first line',
      'second line without closing quote',
      'echo ready',
    ].join('\n')
    const status = redactSecretsWithStatus(unclosedCommand)
    expect(status.unclosedQuote).toBe(true)
    expect(withholdOnUnclosedQuote(unclosedCommand, TEXT_WITHHELD)).toBe(TEXT_WITHHELD)
    expect(withholdOnUnclosedQuote(unclosedCommand, TOOL_DETAIL_WITHHELD)).toBe(TOOL_DETAIL_WITHHELD)
    expect(TEXT_WITHHELD).not.toContain('first line')
    expect(TEXT_WITHHELD).not.toContain('echo ready')
  })

  it('withholds an unclosed multiline credential without exposing the pre-redaction secret', () => {
    const plaintextPassword = 'first-line-plaintext-secret'
    const unclosed = `export DB_PASSWORD="${plaintextPassword}\nsecond-line`
    const status = redactSecretsWithStatus(unclosed)
    expect(status.unclosedQuote).toBe(true)
    expect(status.text).not.toContain(plaintextPassword)
    const withheld = withholdOnUnclosedQuote(unclosed, TEXT_WITHHELD)
    expect(withheld).toBe(TEXT_WITHHELD)
    expect(withheld).not.toContain(plaintextPassword)
    expect(withheld).not.toContain('first-line')
    expect(withheld).not.toContain('second-line')
    expect(withheld).not.toContain('DB_PASSWORD')
  })

  it('withholds unknown-name assignments with an unclosed multiline quote', () => {
    for (const name of ['X', 'MY_VALUE', 'lowercase_name']) {
      const input = `export ${name}="first\nsecond`
      const status = redactSecretsWithStatus(input)
      expect(status.unclosedQuote, name).toBe(true)
      expect(status.text, name).not.toContain('first')
      expect(status.text, name).not.toContain('second')
      expect(withholdOnUnclosedQuote(input, TEXT_WITHHELD), name).toBe(TEXT_WITHHELD)
      expect(withholdOnUnclosedQuote(input, TOOL_DETAIL_WITHHELD), name).toBe(TOOL_DETAIL_WITHHELD)
    }
    const closed = 'export X="first\nsecond"'
    expect(redactSecretsWithStatus(closed).unclosedQuote).toBe(false)
    expect(withholdOnUnclosedQuote(closed, TEXT_WITHHELD)).toBe(closed)
  })

  it('detects unknown-name unclosed quotes across escaped, single-quoted, and = containing values', () => {
    const unclosedCases: Array<[string, string, string[]]> = [
      ['escaped double quote', 'export X="alpha\\"beta\ngamma', ['alpha', 'beta', 'gamma']],
      ['single-quoted value', "export X='delta\nepsilon", ['delta', 'epsilon']],
      ['multiline value with =', 'export X="line1=one\nline2=two', ['line1=one', 'line2=two']],
    ]
    for (const [label, input, fragments] of unclosedCases) {
      const status = redactSecretsWithStatus(input)
      expect(status.unclosedQuote, label).toBe(true)
      expect(status.text, label).toBe('export X=<secret-token>')
      for (const fragment of fragments) {
        expect(status.text, `${label}: ${fragment}`).not.toContain(fragment)
      }
      expect(withholdOnUnclosedQuote(input, TEXT_WITHHELD), label).toBe(TEXT_WITHHELD)
      expect(withholdOnUnclosedQuote(input, TOOL_DETAIL_WITHHELD), label).toBe(TOOL_DETAIL_WITHHELD)
    }
    const closedCases: Array<[string, string]> = [
      ['escaped double quote', 'export X="alpha\\"beta\ngamma"'],
      ['single-quoted value', "export X='delta\nepsilon'"],
      ['multiline value with =', 'export X="line1=one\nline2=two"'],
    ]
    for (const [label, input] of closedCases) {
      expect(redactSecretsWithStatus(input).unclosedQuote, label).toBe(false)
      expect(withholdOnUnclosedQuote(input, TEXT_WITHHELD), label).toBe(input)
    }
  })

  it('withholds retained user/assistant text entirely when a credential quote is unclosed', async () => {
    const session = await makeSession('retained-unclosed-quote')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'export DB_PASSWORD="unclosed user secret\nfollowing user text' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: "export API_TOKEN='unclosed assistant secret\nfollowing assistant text" }],
        source: { provider: 'main', model: 'main-model' },
      }),
    }, { surfaceOp: 'append' })
    const state = fold(session)
    expect(state.entries).toHaveLength(2)
    expect(state.entries[0]?.text).toBe(TEXT_WITHHELD)
    expect(state.entries[1]?.text).toBe(TEXT_WITHHELD)
    expect(state.entries[0]?.text).not.toContain('tool detail')
    expect(TEXT_WITHHELD).not.toBe(TOOL_DETAIL_WITHHELD)
    const dumped = JSON.stringify(state)
    for (const text of [
      'unclosed user secret', 'following user text', 'unclosed assistant secret', 'following assistant text',
      'DB_PASSWORD', 'API_TOKEN',
    ]) {
      expect(dumped, text).not.toContain(text)
    }
  })

  it('retains bounded, redacted tool inputs and outputs alongside name and outcome', async () => {
    const session = await makeSession('tool-activity')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '检查部署' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '先看一下日志' }],
        source: { provider: 'main', model: 'main-model' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'call-1' as never, name: 'bash',
      arguments: '{"command":"cat /tmp/SUPER-SECRET-ARG"}',
    })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: 'call-1' as never,
        content: [{ type: 'text', text: 'SUPER-SECRET-TOOL-OUTPUT' }],
        isError: true,
      }),
      error: { name: 'ToolError', code: 'EACCES' },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const state = fold(session)
    expect(state.tools).toEqual([{
      seq: expect.any(Number),
      turn: 1,
      callId: 'call-1',
      name: 'bash',
      status: 'failed',
      errorCode: 'EACCES',
      input: '{"command":"cat /tmp/SUPER-SECRET-ARG"}',
      output: 'SUPER-SECRET-TOOL-OUTPUT',
    }])
    const transcript = buildTranscript(state, 1, 500)
    expect(transcript?.toolActivity).toEqual(state.tools)
  })

  it('redacts and bounds retained tool excerpts', async () => {
    const session = await makeSession('tool-details-bounded')
    session.append('turn/start', { turn: 1 })
    const secret = 'sk-' + 'abcdefghijklmnopqrstuv'
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'call-3' as never, name: 'bash',
      arguments: `curl -H "Authorization: Bearer ${secret}" ${'x'.repeat(600)}`,
    })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: 'call-3' as never,
        content: [{ type: 'text', text: `result contains ${secret} and ${'y'.repeat(600)}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const state = fold(session)
    const tool = state.tools[0]!
    expect(tool.input).toContain('<secret-token>')
    expect(tool.output).toContain('<secret-token>')
    expect(tool.input).not.toContain(secret)
    expect(tool.output).not.toContain(secret)
    expect(Array.from(tool.input ?? '').length).toBeLessThanOrEqual(300)
    expect(Array.from(tool.output ?? '').length).toBeLessThanOrEqual(300)
  })

  it('hides multiline export blocks with quoted values from every tool-detail output', async () => {
    const session = await makeSession('tool-detail-multiline-export')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'deploy check' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'checking deploy' }],
        source: { provider: 'main', model: 'main-model' },
      }),
    }, { surfaceOp: 'append' })
    const command = [
      'export DB_PASSWORD="db pass',
      'across lines"',
      "export API_TOKEN='api token with spaces'",
      'export SESSION_SECRET=$(cat "/run/secrets/session value")',
      'echo ready',
    ].join('\n')
    const resultText = [
      'export DB_PASSWORD="result db pass',
      'still secret"',
      "export API_TOKEN='result api token'",
    ].join('\n')
    const leaked = [
      'db pass', 'across lines', 'api token with spaces', '/run/secrets/session value',
      'result db pass', 'still secret', 'result api token',
    ]
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'ml-1' as never, name: 'bash',
      arguments: JSON.stringify({ command }),
    })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: 'ml-1' as never,
        content: [{ type: 'text', text: resultText }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const state = fold(session)
    const transcript = buildTranscript(state, 1, 5000)
    const outputs = [JSON.stringify(state), JSON.stringify(transcript)]
    for (const secret of leaked) {
      for (const output of outputs) expect(output, secret).not.toContain(secret)
    }
    expect(state.tools[0]?.input).toContain('<secret-token>')
    expect(state.tools[0]?.output).toContain('<secret-token>')
    expect(state.tools[0]?.input).toContain('echo ready')
    expect(state.tools[0]?.input).not.toContain('db pass')
    expect(state.tools[0]?.output).not.toContain('result db pass')
  })

  it('withholds the whole tool detail with a placeholder when a credential quote is unclosed', async () => {
    const session = await makeSession('tool-detail-unclosed-quote')
    session.append('turn/start', { turn: 1 })
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'uq-1' as never, name: 'bash',
      arguments: JSON.stringify({
        command: 'export DB_PASSWORD="unclosed secret value\necho ready',
      }),
    })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: 'uq-1' as never,
        content: [{ type: 'text', text: "export API_TOKEN='also unclosed secret\necho ready" }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const state = fold(session)
    expect(state.tools[0]?.input).toBe(TOOL_DETAIL_WITHHELD)
    expect(state.tools[0]?.output).toBe(TOOL_DETAIL_WITHHELD)
    const dumped = JSON.stringify(state)
    for (const text of ['unclosed secret value', 'also unclosed secret', 'echo ready', 'DB_PASSWORD', 'API_TOKEN']) {
      expect(dumped, text).not.toContain(text)
    }
  })

  it('redacts credential-like bash arguments and results before retaining tool details', async () => {
    const session = await makeSession('tool-detail-redaction')
    session.append('turn/start', { turn: 1 })
    const secrets = [
      'abc123XYZ',
      'superSecretValue123',
      'my secret pass',
      'hunter2pw',
      'cliToken456',
      'topSecretBearer456',
      'dXNlcjpwYXNz',
      's3cr3tJson',
      'urlPass777',
      'resultToken789',
      'resultSecret789',
      'resultPass789',
    ]
    const calls: Array<[string, string, string]> = [
      ['c1', JSON.stringify({ command: 'TOKEN=abc123XYZ npm run deploy' }), 'deployed ok'],
      ['c2', JSON.stringify({ command: 'export API_SECRET=superSecretValue123' }), 'ok'],
      ['c3', JSON.stringify({ command: 'PASSWORD="my secret pass" python app.py' }), 'ok'],
      ['c4', JSON.stringify({ command: 'mysql --password=hunter2pw -u root' }), 'ok'],
      ['c5', JSON.stringify({ command: 'curl --token cliToken456 https://example.test' }), 'ok'],
      ['c6', JSON.stringify({ command: 'curl -H "Authorization: Bearer topSecretBearer456" https://example.test' }), 'ok'],
      ['c7', JSON.stringify({ command: "echo '{\"client_secret\":\"s3cr3tJson\"}'" }), 'ok'],
      ['c8', JSON.stringify({ command: 'curl https://user:urlPass777@example.test/path' }), 'ok'],
      ['c9', JSON.stringify({ command: 'run checks' }), 'token=resultToken789 secret: resultSecret789 password=resultPass789 Authorization: Basic dXNlcjpwYXNz'],
    ]
    for (const [callId, args, output] of calls) {
      session.append('tool/call', { turn: 1, step: 1, callId: callId as never, name: 'bash', arguments: args })
      session.append('tool/result', {
        turn: 1, step: 1,
        message: createToolResultMessage({
          callId: callId as never,
          content: [{ type: 'text', text: output }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
    }
    const state = fold(session)
    const serialized = JSON.stringify(state)
    for (const secret of secrets) expect(serialized, secret).not.toContain(secret)
    expect(state.tools[0]?.input).toContain('TOKEN=<secret-token> npm run deploy')
    expect(state.tools[5]?.input).toContain('Authorization: Bearer <secret-token>')
    expect(state.tools[8]?.output).toContain('token=<secret-token>')
    expect(state.tools[8]?.output).toContain('password=<secret-token>')
    expect(state.tools[8]?.output).toContain('Authorization: Basic <secret-token>')
  })

  it('does not treat benign token/secret/password mentions as credentials', async () => {
    const session = await makeSession('tool-detail-benign')
    session.append('turn/start', { turn: 1 })
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'b1' as never, name: 'bash',
      arguments: JSON.stringify({ command: 'echo "token budget and secret sauce" && plan password reset flow' }),
    })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: 'b1' as never,
        content: [{ type: 'text', text: 'token budget unchanged; password reset flow documented' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const state = fold(session)
    expect(state.tools[0]?.input).toContain('token budget and secret sauce')
    expect(state.tools[0]?.input).toContain('password reset flow')
    expect(state.tools[0]?.output).toContain('password reset flow documented')
    expect(state.tools[0]?.input).not.toContain('<secret-token>')
  })


  it('keeps a tool call visible until its result arrives, then records success', async () => {
    const session = await makeSession('tool-pending')
    session.append('turn/start', { turn: 1 })
    session.append('tool/call', { turn: 1, step: 1, callId: 'call-2' as never, name: 'read' })
    expect(fold(session).tools[0]).toMatchObject({ name: 'read', status: 'called' })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: 'call-2' as never,
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    expect(fold(session).tools[0]).toMatchObject({ name: 'read', status: 'ok' })
    expect(fold(session).tools[0]?.errorCode).toBeUndefined()
  })

  it('keeps the suggestion cursor untouched: the durable value is not in the log', async () => {
    // The dedupe cursor is seeded from the storage-domain record on first touch
    // (see src/index.ts), never folded from the log — that is the whole point of
    // moving durability off the session log. A historical suggestion record
    // replayed into the fold must therefore leave the cursor alone rather than
    // resurrecting the retired log-event design.
    const session = await makeSession('cursor')
    appendTurn(session, 1, '问', '答')
    expect(fold(session).lastSuggestedTurn).toBe(-1)
    session.append('plugin:nextup/suggested' as never, {
      version: 1, turn: 1, baseSeq: 2, text: '建议', truncated: false, acceptKey: 'Tab',
    } as never)
    expect(fold(session).lastSuggestedTurn).toBe(-1)
  })

  it('does not retain the payload of a plugin-private suggestion record', async () => {
    // Whatever an earlier build left in the log must not leak into the retained
    // transcript that is fed to the auxiliary call.
    const session = await makeSession('ignored-record')
    appendTurn(session, 1, '问', '答')
    const before = fold(session)
    session.append('plugin:nextup/suggested' as never, {
      version: 1, turn: 1, baseSeq: 2, text: '建议', truncated: false, acceptKey: 'Tab',
    } as never)
    const after = fold(session)
    expect(after.entries).toEqual(before.entries)
    expect(after.lastCompletedTurn).toBe(1)
  })
})

describe('buildTranscript over fold state', () => {
  it('returns undefined before any turn completes', async () => {
    const session = await makeSession('no-completed')
    session.append('turn/start', { turn: 1 })
    expect(buildTranscript(fold(session), 1, 500)).toBeUndefined()
  })

  it('selects the completed-turn window the fold retained', async () => {
    const session = await makeSession('window')
    appendTurn(session, 1, '旧问题', '旧回答')
    appendTurn(session, 2, '新问题', '新回答')
    const transcript = buildTranscript(fold(session), 1, 500)
    expect(transcript?.pairs.map(pair => pair.text)).toEqual(['新问题', '新回答'])
  })
})

describe('session context fold', () => {
  it('folds goal, plan mode, latest todo snapshot, and redacts unclosed values', async () => {
    const session = await makeSession('context-fold')
    session.append('turn/start', { turn: 1 })
    session.append('todo/write' as never, { todos: [
      { content: 'inspect auth flow', status: 'completed' },
      { content: 'write failing test', status: 'in_progress' },
      { content: 'export DB_PASSWORD="open', status: 'pending' },
      { content: 'drop invalid status', status: 'bogus' },
    ] } as never)
    session.append('plan/mode' as never, { active: true } as never)
    session.append('goal/change' as never, {
      operation: 'set',
      version: 1,
      goal: { id: 'g1', revision: 1, objective: 'ship session-aware advice', phase: 'active', maxGoalRounds: 3 },
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 2,
    } as never)
    appendTurn(session, 1, '继续', '已更新')

    let state = fold(session)
    expect(state.context).toEqual({
      goal: { objective: 'ship session-aware advice', phase: 'active' },
      planActive: true,
      todos: [
        { content: 'inspect auth flow', status: 'completed' },
        { content: 'write failing test', status: 'in_progress' },
        { content: TEXT_WITHHELD, status: 'pending' },
      ],
    })
    expect(buildTranscript(state, 1, 5000)?.context).toEqual(state.context)

    session.append('todo/write' as never, { todos: [{ content: 'next task', status: 'pending' }] } as never)
    session.append('plan/mode' as never, { active: false } as never)
    session.append('goal/change' as never, {
      operation: 'clear', version: 1, cleared: { id: 'g1', revision: 1 }, clearedAt: 3,
    } as never)
    state = fold(session)
    expect(state.context).toEqual({
      goal: null,
      planActive: false,
      todos: [{ content: 'next task', status: 'pending' }],
    })
    expect(buildTranscript(state, 1, 5000)?.context).toEqual(state.context)
  })

  it('bounds retained context and ignores malformed context events', () => {
    let state = applyTranscriptProjection(EMPTY_TRANSCRIPT_STATE, {
      type: 'todo/write', data: { todos: 'not an array' },
    } as never)
    expect(state).toBe(EMPTY_TRANSCRIPT_STATE)
    state = applyTranscriptProjection(EMPTY_TRANSCRIPT_STATE, {
      type: 'plan/mode', data: { active: 'yes' },
    } as never)
    expect(state).toBe(EMPTY_TRANSCRIPT_STATE)
    state = applyTranscriptProjection(EMPTY_TRANSCRIPT_STATE, {
      type: 'goal/change', data: { operation: 'set', goal: { objective: 42, phase: 'active' } },
    } as never)
    expect(state).toBe(EMPTY_TRANSCRIPT_STATE)

    state = applyTranscriptProjection(EMPTY_TRANSCRIPT_STATE, {
      type: 'goal/change',
      data: { operation: 'set', goal: { objective: 'g'.repeat(400), phase: 'active' } },
    } as never)
    expect(state.context.goal?.objective.length).toBe(CONTEXT_GOAL_MAX_CHARS)

    const manyTodos = Array.from({ length: CONTEXT_TODO_MAX_ITEMS + 5 }, (_, index) => ({
      content: 't'.repeat(CONTEXT_TODO_MAX_CHARS + 50) + String(index),
      status: 'pending',
    }))
    state = applyTranscriptProjection(EMPTY_TRANSCRIPT_STATE, {
      type: 'todo/write', data: { todos: manyTodos },
    } as never)
    expect(state.context.todos).toHaveLength(CONTEXT_TODO_MAX_ITEMS)
    expect(state.context.todos.every(todo => todo.content.length <= CONTEXT_TODO_MAX_CHARS)).toBe(true)
  })
})

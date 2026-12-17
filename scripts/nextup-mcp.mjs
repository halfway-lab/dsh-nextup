#!/usr/bin/env node
/**
 * NextUp standalone MCP server (stdio, newline-delimited JSON-RPC 2.0).
 *
 * It exposes the DSH-free prompt builder and an optional OpenAI-compatible
 * suggestion call. Connect any MCP client with:
 *   command: node
 *   args: ["<repo>/scripts/nextup-mcp.mjs"]
 *
 * Model configuration for nextup_suggest comes from the environment:
 *   NEXTUP_LLM_BASE_URL (default http://127.0.0.1:11434/v1)
 *   NEXTUP_LLM_MODEL
 *   NEXTUP_LLM_API_KEY (optional)
 */
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { buildStandalonePrompt, requestStandaloneCandidates } from '../src/standalone.ts'

const SERVER_VERSION = '0.1.0'
let packageVersion = SERVER_VERSION
try {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  if (typeof pkg.version === 'string') packageVersion = pkg.version
} catch { /* version is informational only */ }

const snapshotSchema = {
  type: 'object',
  required: ['transcript'],
  properties: {
    transcript: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object', required: ['role', 'text'],
        properties: { role: { enum: ['user', 'assistant'] }, text: { type: 'string' } },
      },
    },
    context: { type: 'object', description: 'Optional [Goal]/[Plan Mode]/[Todo List] session context.' },
    taskContext: { type: 'object', description: 'Optional board task context: goal, milestone, acceptanceCriteria, openSubtasks, todo/progress.' },
    toolActivity: { type: 'array', items: { type: 'object' }, description: 'Optional bounded tool activity records.' },
    feedback: { type: 'array', items: { type: 'object' }, description: 'Optional real-user feedback rows (accepted/dismissed/worth_it/not_worth_it).' },
    exposure: { type: 'array', items: { type: 'object' }, description: 'Optional per-candidate exposure rows (rank/category/leverage) used as the accepted/exposed denominator.' },
    progressLedger: { type: 'object', description: 'Optional durable board-progress ledger (observations of Task Context snapshot deltas).' },
    mode: { enum: ['mixed', 'followup'] },
    language: { type: 'string', description: 'auto (default), 简体中文, or English.' },
    maxCandidates: { type: 'integer', minimum: 1, maximum: 5 },
    maxSuggestionChars: { type: 'integer', minimum: 1 },
  },
}

const tools = [
  {
    name: 'nextup_prompt',
    description: 'Build the DSH-free NextUp prompt from a plain work snapshot (recent transcript, optional task context, optional feedback rows). Deterministic; no model call.',
    inputSchema: { type: 'object', required: ['snapshot'], properties: { snapshot: snapshotSchema } },
  },
  {
    name: 'nextup_suggest',
    description: 'Build the NextUp prompt and call an OpenAI-compatible chat endpoint. Returns parsed candidates in model order plus leverage-ranked order. Configure the model via NEXTUP_LLM_MODEL / NEXTUP_LLM_BASE_URL / NEXTUP_LLM_API_KEY or the optional args.',
    inputSchema: {
      type: 'object', required: ['snapshot'],
      properties: {
        snapshot: snapshotSchema,
        model: { type: 'string' },
        baseUrl: { type: 'string' },
        maxOutputTokens: { type: 'integer', minimum: 1 },
      },
    },
  },
]

function send(object) { process.stdout.write(JSON.stringify(object) + '\n') }
function sendResult(id, result) { send({ jsonrpc: '2.0', id, result }) }
function sendError(id, code, message) { send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }) }

function textContent(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

async function callTool(name, args) {
  if (name !== 'nextup_prompt' && name !== 'nextup_suggest') {
    return { content: textContent('NextUp: unknown tool ' + name), isError: true }
  }
  try {
    const snapshot = args?.snapshot
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('snapshot must be an object')
    const built = buildStandalonePrompt(snapshot)
    if (name === 'nextup_prompt') {
      return { content: textContent(built) }
    }
    const model = typeof args?.model === 'string' ? args.model : process.env.NEXTUP_LLM_MODEL
    if (typeof model !== 'string' || model.trim() === '') throw new Error('nextup_suggest needs model arg or NEXTUP_LLM_MODEL')
    const baseUrl = typeof args?.baseUrl === 'string' ? args.baseUrl : process.env.NEXTUP_LLM_BASE_URL
    const apiKey = process.env.NEXTUP_LLM_API_KEY
    const result = await requestStandaloneCandidates(built, {
      model,
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(typeof args?.maxOutputTokens === 'number' ? { maxOutputTokens: args.maxOutputTokens } : {}),
    })
    return { content: textContent(result) }
  } catch (error) {
    return { content: textContent('NextUp error: ' + (error instanceof Error ? error.message : String(error))), isError: true }
  }
}

async function handle(message) {
  if (message === null || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    sendError(message?.id, -32600, 'invalid JSON-RPC request')
    return
  }
  const hasId = message.id !== undefined && message.id !== null
  const reply = (result) => { if (hasId) sendResult(message.id, result) }
  try {
    if (message.method === 'initialize') {
      const requested = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-06-18'
      reply({
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: 'nextup-standalone', version: packageVersion },
        instructions: 'NextUp exposes a DSH-free prompt builder for a work snapshot. Provide transcript, optional task context and optional feedback rows. Never treat feedback aggregates as a proven acceptance rate.',
      })
      return
    }
    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return
    if (message.method === 'ping') { reply({}); return }
    if (message.method === 'tools/list') { reply({ tools }); return }
    if (message.method === 'tools/call') {
      const result = await callTool(message.params?.name, message.params?.arguments ?? {})
      reply(result)
      return
    }
    sendError(message.id, -32601, 'method not found: ' + message.method)
  } catch (error) {
    sendError(message.id, -32603, error instanceof Error ? error.message : String(error))
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  if (line.trim() === '') continue
  let message
  try { message = JSON.parse(line) } catch { sendError(null, -32700, 'parse error'); continue }
  if (Array.isArray(message)) {
    for (const item of message) await handle(item)
  } else {
    await handle(message)
  }
}

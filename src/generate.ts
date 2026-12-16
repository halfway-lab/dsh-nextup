/**
 * Bounded auxiliary suggestion generation: transcript framing, secret
 * redaction, route resolution, deadline-fused LLM dispatch, and output
 * sanitization. Generation is PURE with respect to durability: it returns the
 * suggestion payload and the caller persists it through the plugin's own
 * storage domain (see ./records.ts). Nothing is ever written to the session
 * log — that is what made sessions unreadable (issue #4).
 * @module dsh-nextup/generate
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  createUserMessage,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { FinishReason, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { deadline, MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { NextUpStorageRecord } from './domain.ts'
import {
  cleanSuggestion, hasCJK, sanitizeSuggestion, shouldFilterProactiveSuggestion, shouldFilterSuggestion,
} from './sanitize.ts'
import { frameNextUpTaskContext } from './task-context.ts'
import type {
  NextUpAdvisoryCategory, NextUpCandidate, NextUpCandidateKind, NextUpMode, NextUpPreviewCandidate,
  NextUpSessionContext, NextUpTaskContext, NextUpToolActivityEntry, NextUpTranscriptState,
} from './types.ts'
import type { Config } from './index.ts'

/** Capability-owned timeout reason code for auxiliary suggestion requests. */
export const NEXTUP_TIMEOUT_CODE = 'NEXTUP_TIMEOUT'

/**
 * Suggestion generation is an opportunistic, must-be-fast-and-cheap auxiliary
 * call: reasoning/thinking is disabled. `off` maps to `thinking: disabled` on
 * the DeepSeek adapter and to `reasoning_effort: off` on OpenAI-compatible
 * (pi-ai) routes, so the request never spends budget on a chain of thought.
 */
const NEXTUP_REASONING_EFFORT = ReasoningEffortId('off')

/**
 * Informational purpose tag for auxiliary suggestion calls. The published
 * `GenerateOptions['purpose']` union predates the nextup capability and
 * no provider tailors transport for it yet, so the literal widens through
 * `unknown` once; the runtime value stays `'nextup'` for providers that
 * learn it later.
 */
const NEXTUP_PURPOSE = 'nextup' as unknown as Exclude<GenerateOptions['purpose'], undefined>

/**
 * Output-budget multiplier for the one retry after a thinking model spends its
 * whole budget on reasoning. `reasoningEffort: 'off'` only disables thinking on
 * adapters that honor it (the pi-ai adapter omits the option instead), so the
 * fallback must not depend on any provider-specific flag.
 */
const THINKING_RETRY_MAX_TOKENS_MULTIPLIER = 4

/** Validated immutable suggestion policy. */
export interface ResolvedNextUpConfig extends Config {}

/** Complete configuration key set for direct construction validation. */
const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'maxInputBytes',
  'maxOutputTokens',
  'timeoutMs',
  'maxRecentTurns',
  'maxTranscriptChars',
  'maxSuggestionChars',
  'maxCandidates',
  'mode',
  'provider',
  'model',
  'acceptKey',
])

/** Hard upper bound on generated candidates per completed turn. */
export const MAX_CANDIDATES = 5

/** Default candidate count when the policy omits `maxCandidates`. */
export const DEFAULT_CANDIDATES = 3

/** Validate one positive integer limit. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`nextup: ${name} must be a positive integer`)
  }
}

/**
 * Read one configuration field as plain data.
 *
 * `dsh >= 0.2.0` settings expose a `volatile()`-marked field as a live
 * reference (`{ get(), set() }`) rather than the value itself, so the loader
 * hands this plugin reference objects for exactly the fields the settings form
 * may edit live. Everything downstream wants plain JSON, so unwrap here — at
 * the one boundary where untrusted config enters — rather than at each read.
 * A non-reference value passes through unchanged, which keeps the plugin usable
 * with a plain config object (tests, direct composition).
 * @param value - a config field, possibly a volatile reference.
 * @returns the plain value.
 */
function readConfigField(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): unknown }).get()
  }
  return value
}

/**
 * Unwrap every volatile reference in a config object, dropping `undefined`
 * fields so an absent optional stays absent rather than becoming an explicit
 * undefined key.
 * @param config - the raw plugin config.
 * @returns a plain object of resolved values.
 */
function unwrapVolatileFields(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(config)) {
    const value = readConfigField(raw)
    if (value !== undefined) out[key] = value
  }
  return out
}

/**
 * Validate and detach the required suggestion policy.
 * @param config - untrusted plugin configuration.
 * @returns immutable policy with optional route absence preserved.
 */
export function resolveNextUpConfig(config: Config): ResolvedNextUpConfig {
  const candidate: unknown = config
  if (candidate === null || typeof candidate !== 'object') {
    throw new Error('nextup: configuration is required')
  }
  const value = unwrapVolatileFields(candidate as Record<string, unknown>) as unknown as Config
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`nextup: unknown config key "${key}"`)
  }
  assertPositiveInteger('maxInputBytes', value.maxInputBytes)
  assertPositiveInteger('maxOutputTokens', value.maxOutputTokens)
  assertPositiveInteger('timeoutMs', value.timeoutMs)
  if (value.maxRecentTurns !== undefined) assertPositiveInteger('maxRecentTurns', value.maxRecentTurns)
  assertPositiveInteger('maxTranscriptChars', value.maxTranscriptChars)
  assertPositiveInteger('maxSuggestionChars', value.maxSuggestionChars)
  if (value.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`nextup: timeoutMs must not exceed ${MAX_TIMER_DELAY_MS}`)
  }
  // provider and model are independent per-field overrides of the session route:
  // either may be set alone and the missing member falls back to the session's
  // latest logged route (see routeOf). Only a present override is validated.
  if (value.provider !== undefined
    && (typeof value.provider !== 'string' || value.provider.length === 0)) {
    throw new Error('nextup: provider override must be a non-empty string')
  }
  if (value.model !== undefined
    && (typeof value.model !== 'string' || value.model.length === 0)) {
    throw new Error('nextup: model override must be a non-empty string')
  }
  if (value.acceptKey !== undefined
    && (typeof value.acceptKey !== 'string' || value.acceptKey.trim().length === 0)) {
    throw new Error('nextup: acceptKey must be a non-empty shortcut string')
  }
  const maxCandidates = value.maxCandidates ?? DEFAULT_CANDIDATES
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > MAX_CANDIDATES) {
    throw new Error(`nextup: maxCandidates must be an integer between 1 and ${MAX_CANDIDATES}`)
  }
  const mode = value.mode ?? 'mixed'
  if (mode !== 'followup' && mode !== 'mixed') {
    throw new Error('nextup: mode must be "followup" or "mixed"')
  }
  return deepFreeze(Object.assign({}, value, { maxCandidates, mode }))
}

/**
 * Stable instruction for the suggestion extraction call. The model is bound to
 * predicting the user's next prompt in the user's own voice, forbidden from
 * generating content or meta-text; `language` constrains the reply language to
 * match the conversation.
 * @param maxSuggestionChars - visible-character cap baked into the instruction.
 * @param language - reply language ("简体中文" for CJK conversations, else "English").
 * @param maxCandidates - how many next-prompt alternatives to request (1 = one line).
 */
export function systemPrompt(
  maxSuggestionChars: number,
  language: string,
  maxCandidates = 1,
  mode: NextUpMode = 'followup',
): string {
  if (mode === 'mixed') return mixedSystemPrompt(maxSuggestionChars, language, maxCandidates)
  if (language === '简体中文') return chineseSystemPrompt(maxSuggestionChars, maxCandidates)
  const multiple = maxCandidates > 1
  return [
    'You are a prompt suggestion generator. Your ONLY purpose is to predict the user\'s next prompt in a coding-assistant chat — never to generate content.',
    '',
    'Your job:',
    '1. Read the user\'s most recent message and the assistant\'s final answer.',
    '2. Predict what the USER would naturally type next — not what the assistant should do.',
    ...(multiple
      ? [`3. Offer up to ${maxCandidates} alternatives, ordered from most to least likely, each taking a distinct angle. Output fewer when only one is plausible.`]
      : []),
    '',
    'CRITICAL CONSTRAINTS:',
    '- You are NOT a code generator, writer, or task executor.',
    multiple
      ? `- Output at most ${maxCandidates} suggestions, one per line, and nothing else.`
      : '- You MUST respond with ONLY the suggestion text, on a single line.',
    '- NEVER generate, implement, code, or produce any content.',
    '- NEVER provide explanations, reasoning, or extra text.',
    '- NEVER use quotes, labels, Markdown, bullet points, numbering, XML, or formatting.',
    '- Be specific when you can — name files, functions, or actions.',
    '- If the next step is not obvious, reply with nothing at all.',
    '',
    'THE TEST: would the user think "I was just about to type that"?',
    '',
    'EXAMPLES:',
    'User asked "fix the bug and run tests", bug is fixed -> "run the tests"',
    'After code written -> "try it out"',
    'Assistant offers options -> pick the one the user would choose',
    'Assistant asks to continue -> "yes" or "go ahead"',
    'Task complete, obvious follow-up -> "commit this" or "push it"',
    'After an error or misunderstanding -> reply with nothing',
    '',
    'NEVER SUGGEST:',
    '- Evaluative feedback ("looks good", "thanks")',
    '- Questions ("what about...?")',
    '- Assistant-voice phrasing ("Let me...", "I\'ll...", "Here\'s...")',
    '- New ideas the user did not ask about',
    '- Multiple sentences',
    '',
    multiple
      ? `Reply with up to ${maxCandidates} suggestions, one per line, each 3-12 words, no numbering, quotes, or explanation. If the next step is not obvious, reply with nothing.`
      : 'Reply with ONLY the suggestion, 3-12 words, no quotes or explanation. If the next step is not obvious, reply with nothing.',
    '',
    `Language: ${language}`,
    multiple
      ? `At most ${maxSuggestionChars} visible characters per suggestion.`
      : `At most ${maxSuggestionChars} visible characters.`,
  ].join('\n')
}

/**
 * Chinese counterpart of the system prompt. Localizing the instructions and
 * few-shot examples — not just the final `Language:` line — keeps a model from
 * following the English examples and answering an all-Chinese conversation in
 * English.
 * @param maxSuggestionChars - visible-character cap baked into the instruction.
 * @param maxCandidates - how many next-prompt alternatives to request.
 */
function chineseSystemPrompt(maxSuggestionChars: number, maxCandidates: number): string {
  const multiple = maxCandidates > 1
  return [
    '你是一个提示词建议生成器。你唯一的任务是在编程助手对话中预测用户接下来会输入的提示词——绝不生成内容。',
    '',
    '你的工作：',
    '1. 阅读用户最近一条消息和助手的最终回答。',
    '2. 预测用户接下来会自然输入什么——而不是助手应该做什么。',
    ...(multiple
      ? [`3. 最多给出 ${maxCandidates} 条不同的候选，按可能性从高到低排列，每条换一个角度；只明显成立一条时就少给。`]
      : []),
    '',
    '关键约束：',
    '- 你不是代码生成器、写作者或任务执行器。',
    multiple
      ? `- 最多输出 ${maxCandidates} 条建议，每行一条，除此之外什么都不要输出。`
      : '- 你必须只输出建议文本，且只有一行。',
    '- 绝不要生成、实现、编写或产出任何内容。',
    '- 绝不要提供解释、推理或额外文字。',
    '- 绝不要使用引号、标签、Markdown、项目符号、编号、XML 或任何格式。',
    '- 尽量具体——点名文件、函数或操作。',
    '- 即使上下文或回答里包含英文代码、日志、文件名，也只输出简体中文。',
    '- 如果下一步不明显，什么都不要回复。',
    '',
    '检验标准：用户会不会想“我正打算输入这个”？',
    '',
    '示例：',
    '用户说“修好这个 bug 并跑测试”，bug 已修复 -> “跑一下测试”',
    '代码写完后 -> “试试看”',
    '助手给出选项 -> 选择用户会选的那一个',
    '助手询问是否继续 -> “好”或“继续”',
    '任务完成，明显的下一步 -> “提交这个”或“推送”',
    '遇到错误或误解 -> 不回复',
    '',
    '绝不要建议：',
    '- 评价性反馈（“看起来不错”“谢谢”）',
    '- 问句（“那……怎么样？”）',
    '- 助手口吻（“让我……”“我会……”“这是……”）',
    '- 用户没有要求的新想法',
    '- 多句话',
    '',
    multiple
      ? `最多回复 ${maxCandidates} 条建议，每行一条，每条 3-12 个词，不要编号、引号或解释。如果下一步不明显，什么都不回复。`
      : '只回复建议本身，3-12 个词，不要引号或解释。如果下一步不明显，什么都不回复。',
    '',
    '语言：简体中文',
    multiple
      ? `每条最多 ${maxSuggestionChars} 个可见字符。`
      : `最多 ${maxSuggestionChars} 个可见字符。`,
  ].join('\n')
}

/**
 * Mixed-mode instruction: act as a senior development advisor and return
 * categorized improvement candidates (A[category]) with an optional single
 * likely follow-up (F). Follow-up lines keep the user-voice contract; advisor
 * lines may be 1-3 sentences with reason/verification and are checked by the
 * relaxed proactive filter.
 */
function mixedSystemPrompt(maxSuggestionChars: number, language: string, maxCandidates: number): string {
  const count = maxCandidates
  if (language === '简体中文') {
    return [
      '你是一名资深开发顾问与投入取舍评审。你的任务不是列出所有可改进点，而是找出当前最值得投入的下一步：用尽量少的投入，最大化对当前目标/里程碑的推进。请审阅助手的最新回答与可见工作，不仅预测用户下一句，更要给出具体、可执行、能提升结果的下一步建议。',
      '',
      '先在心里比较至少 3 个候选动作，按预期价值从高到低判断：是否直接推进当前目标/里程碑、是否解除主要阻塞、是否降低重大返工/风险、对用户结果的影响，以及所需投入。只输出最高杠杆档位；边缘健壮性补测、命名/格式、小型重构默认不输出，除非它直接阻塞当前里程碑或就是当前必需的验收步骤。最高杠杆不等于最细小的准备步骤：如果低成本的数据采集、扫描、基线或验证属于同一里程碑动作，应把它并入该动作；优先给出能一次产生可验证结果或改变系统的最小完整动作，不要只输出盘点、列清单或定义文档。只有该文档本身是明确的验收物或硬门槛时，才可以把它作为首选。若没有任何候选达到最高杠杆门槛：不要硬凑低价值 A，也不要把一个目标即可覆盖的低价值事项拆成反复提醒；若还能提出其他高价值开发方向或内容，就给一条正常带杠杆分的 A，否则输出恰好一条不带 [Lnn] 的说明：`A[general]: 目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。`',
      '',
      '从这些维度主动寻找机会：correctness（正确性/边界情况）、tests（缺失或薄弱的验证）、performance（性能/内存/扩展性）、security（注入/密钥/权限/隐私/安全风险）、stability（错误处理/失败模式/并发/稳定性）、content（内容/文档/设计的完整、准确、结构与清晰度）、ux（可用性与可访问性）、maintainability（复杂度/架构/可维护性）。',
      '',
      '输出两种候选：',
    '- A[category][L数字]（最高杠杆建议）：用 `A[category][L数字]: ` 开头（category 取上述英文维度之一；L 是 0–100 的杠杆分，越高越值得先做）。每条 1-3 句：写清动作 + 为什么这是当前最值得投入的下一步（预期影响与依据）+ 可验证的完成标准。必须基于对话或工具活动中可见的文件、函数、命令、输出、行为或事实；不要编造文件、API 或结果；不要重复已经完成的事；不要空泛建议（如“多写测试”“提高质量”）。',
    '- F（下一步追问，可选）：用户很可能随即输入的一句话，用户口吻，3-12 个词。最多一条，且只在非常明显时给出。',
    '',
    '若提供了 [Goal]、[Plan Mode] 或 [Todo List] 会话上下文，请据此判断最值得投入的下一步，不要重复已完成事项；上下文可能被截断或脱敏，不能据此臆造未展示的文件或结果。',
    '若提供了 [Task Context]，它是当前任务的权威计划（优先于 [Goal]/[Todo List]）：第一条候选必须是当前最值得投入、能推进 Current milestone（未列出时以 Goal 为准）的下一步动作，并在同一条文本中明确写出「完成标准：…」（可观察、可验证的完成条件）。优先处理未完成的 subtasks/todo，不得重复已完成事项；若下一个未完成项只是准备步骤，而后续验证或实现可以低成本合并，请给出合并后的可验证动作，不要停在准备步骤。仍有未完成里程碑时，不要先给无关的 correctness/tests/security 等 micro-fix，除非它直接阻塞当前里程碑。',
    '若上下文里没有 [Task Context]，也没有 [Goal]、[Plan Mode] 或 [Todo List] 的目标信息，这是最高优先级规则：不要比较候选，不要从最近的小改动作推断“最高杠杆”，不要给任何 A 行 [Lnn] 杠杆分，也不要把最近邻的“补边界测试、补命名或小重构”当作首选。你的整个回答必须只有下面这一行，不要附加 F 或解释：`A[general]: 当前缺少明确的 Goal、milestone 或验收标准；请补充当前目标后再判断最高杠杆下一步。`',
    '',
    '规则：',
      `- 总共最多输出 ${count} 行；默认只输出 1 条首选 A；只有存在同档高价值备选时才追加，绝不用低价值条目凑数。`,
      '- 正常 A 候选必须在 category 后带 `[L0-100]` 杠杆分；第一条 A 必须是本轮的最高杠杆下一步（top-1），多条时按杠杆分从高到低排序；不要因为某个维度有可改进点就输出低优先级补测。唯一例外是“目前方向没有高价值投入”的无分说明行，以及缺少 Goal/Task Context 时请求补充目标的 `A[general]: ` 说明行。',
      '- 先列 A，再列可选的 F 行。',
      '- 每行以 `F: ` 或 `A[category][L数字]: ` 开头（无高价值说明行或缺少 Goal/Task Context 的说明行用 `A[general]: `）；不要项目符号、编号或额外解释。',
      '- 若有别的高价值方向，用正常带分 A 提出；否则输出上述无分说明行，不要什么都不说，也不要硬凑低价值补测。',
      '',
      '输出格式示例：',
      'A[correctness][L95]: 先修复主流程中会让用户无法完成结算的 X 缺陷——修复后核心路径即可验收；完成标准：重放 Y 场景通过且现有测试全绿。',
      'F: 继续',
      '',
      '语言：简体中文',
      `每条最多 ${maxSuggestionChars} 个可见字符。`,
    ].join('\n')
  }
  return [
    'You are a senior development advisor and investment reviewer. Your job is not to enumerate every possible improvement; it is to identify the single next step most worth investing in right now — the action with the greatest expected value for the current goal. Review the assistant\'s latest answer and the visible work. Do not merely predict the user\'s next message: give a concrete, actionable next step that moves the result forward.',
    '',
    'Before answering, silently compare at least three candidate actions and rank them by expected value: progress toward the current goal/milestone, unblocking impact, reduction of major risk/rework, user-visible outcome, and effort. Keep only the highest-leverage tier. Edge-case robustness tests, naming/formatting, and small refactors are low-leverage by default — omit them unless they directly block the current milestone or are a required acceptance step. High leverage is not the same as the smallest preparatory step. If a cheap measurement, scan, baseline, or verification belongs to the same milestone action, include it in that action: prefer the smallest complete action that produces a verifiable result or changes the system over a pure inventory, list, or definition document. A planning artifact is a valid top pick only when it is an explicit acceptance deliverable or a hard gate. If no candidate clears the highest-leverage bar, do not pad with low-value A lines and do not turn one low-value item (that a single goal could cover) into repeated user work. If another high-value development direction or content exists, give one normally scored A; otherwise output exactly one unscored note line: `A[general]: No high-value investment direction is available right now; you can proceed with a low-priority edge-case robustness batch.`',
    '',
    'Look proactively across these dimensions: correctness (bugs/edge cases), tests (missing or weak verification), performance (speed/memory/scaling), security (injection/secrets/permissions/privacy), stability (error handling/failure modes/races), content (completeness/accuracy/structure/clarity of docs, content, or design), ux (usability/accessibility), maintainability (complexity/architecture).',
    '',
    'Produce two kinds of candidates:',
    '- A[category][Lnn] (highest-leverage advice): start the line with `A[category][Lnn]: ` (category is one of the English names above; L is a 0-100 leverage score, higher means more worth doing first). Use 1-3 sentences: state the action, why it is the most worthwhile next investment now (expected impact and evidence), and a verifiable completion criterion. Ground it in files, functions, commands, outputs, behaviors, or facts visible in the conversation or tool activity. Never invent files, APIs, or results. Do not suggest something already done. Avoid generic advice ("write more tests", "improve quality").',
    '- F (follow-up, optional): a message the user would likely type next, in their voice, 3-12 words. Include at most one F line and only when it is clearly likely.',
    '',
    'If session context sections ([Goal], [Plan Mode], [Todo List]) are present, use them to choose the next concrete action and avoid repeating completed work; the context may be truncated or redacted, so never invent files or results from it.',
    'If [Task Context] is present, it is the authoritative current plan (over [Goal]/[Todo List]): the first candidate must be the most worthwhile next action that advances Current milestone (or the Goal when no milestone is listed), and must state an observable completion criterion in the same candidate text (for example "Done when: ..."). Prefer unfinished subtasks/todos and never repeat completed work. If the next unfinished item is only preparation and a later verification or implementation step is cheap to combine with it, give the combined verifiable action instead of stopping at preparation. While an open milestone remains, do not lead with unrelated correctness/tests/security micro-fixes unless they directly block that milestone.',
    'If there is no [Task Context] and no [Goal], [Plan Mode] or [Todo List] goal information, this rule overrides all others: do not compare candidates, do not infer a highest-leverage pick from the latest small change, do not attach a [Lnn] leverage score to any A line, and do not treat a nearest-neighbour test patch, boundary test, naming tweak, or small refactor as the top pick. Your entire reply must be exactly this line, with no F line or explanation: `A[general]: There is no explicit Goal, milestone, or acceptance criteria; please state the current goal before choosing a highest-leverage next step.`',
    '',
    'Rules:',
    `- Output at most ${count} lines total; default to exactly one top-pick A; add another A only when it is a genuinely comparable high-leverage alternative; never pad with low-value items.`,
    '- Normally every A must include an `[L0-100]` leverage score after its category. The first A must be this turn\'s highest-leverage next step (top-1); if there are more, order them by leverage score descending. Do not output a low-priority edge-case robustness test merely because a dimension has room for improvement. The sole exceptions are the unscored no-high-value-direction note and the unscored missing-goal note described above.',
    '- List A lines first, then the optional F line.',
    '- One candidate per line, starting with `F: ` or `A[category][Lnn]: ` (use `A[general]: ` for the unscored no-high-value note or the missing-goal note); no bullets, numbering, or extra explanation.',
    '- If another high-value direction exists, propose it as a normally scored A; otherwise output the unscored note instead of silence or padding with a low-value test.',
    '',
    'Example format:',
    'A[correctness][L95]: Fix the checkout bug that blocks users from completing payment — this unlocks the core path; Done when: replaying scenario Y passes and the existing tests stay green.',
    'F: continue',
    '',
    `Language: ${language}`,
    `At most ${maxSuggestionChars} visible characters per line.`,
  ].join('\n')
}

/**
 * Pick the reply language for the suggestion. The newest user message decides
 * when it carries CJK text; when it does not (a short English command like
 * "ok", a pasted log, a path, or an English quotation), the recent conversation
 * breaks the tie: two or more CJK user messages among the last four, or CJK
 * among the eight messages before this user (including assistant replies),
 * keep Chinese. That distinguishes an English quotation inside a Chinese
 * conversation from a single English message with no Chinese context.
 * @param pairs - the window passed to the model (newest last).
 * @param history - older retained user/assistant pairs, oldest first, used only
 *   to judge the conversation language when the window is all non-CJK.
 * @returns "简体中文" for a Chinese conversation, otherwise "English".
 */
export function suggestionLanguage(
  pairs: readonly TranscriptPair[],
  history: readonly TranscriptPair[] = [],
): string {
  const messages = [...history, ...pairs]
  const users = messages.filter(pair => pair.role === 'user')
  if (users.length === 0) return 'English'
  const latest = users[users.length - 1]
  if (latest === undefined) return 'English'
  if (hasCJK(latest.text)) return '简体中文'
  const recent = users.slice(-4)
  const cjkCount = recent.filter(user => hasCJK(user.text)).length
  if (cjkCount >= 2) return '简体中文'
  // The user-window alone can collapse to one English row when prior turns
  // have no retained source.kind=user message (for example automated goal
  // prompts). The assistant text immediately before this user is still
  // bounded conversation evidence, not a language switch.
  const latestIndex = messages.lastIndexOf(latest)
  const contextBefore = messages.slice(Math.max(0, latestIndex - 8), latestIndex)
  return contextBefore.some(message => hasCJK(message.text)) ? '简体中文' : 'English'
}

/** Most tool-activity rows included in one prompt. */
export const MAX_PROMPT_TOOL_ENTRIES = 24

/** Frame the kept pairs and tool-activity summary as labelled blocks. */
function frameTranscript(
  pairs: readonly TranscriptPair[],
  tools: readonly {
    readonly name: string
    readonly status: string
    readonly errorCode?: string
    readonly input?: string
    readonly output?: string
  }[],
  includeToolDetails = false,
  context?: NextUpSessionContext,
  taskContext?: NextUpTaskContext,
): string {
  const blocks: string[] = []
  if (context !== undefined) {
    if (context.goal !== null) {
      blocks.push(`[Goal]\n${context.goal.objective} (phase: ${context.goal.phase})`)
    }
    if (context.planActive) blocks.push('[Plan Mode]\nactive')
    if (context.todos.length > 0) {
      blocks.push('[Todo List]\n' + context.todos.map(todo => (
        `- [${todo.status}] ${todo.content}`
      )).join('\n'))
    }
  }
  if (taskContext !== undefined) blocks.push(frameNextUpTaskContext(taskContext))
  for (const pair of pairs) {
    blocks.push(pair.role === 'user' ? `[User Message]\n${pair.text}` : `[Assistant Response]\n${pair.text}`)
  }
  if (tools.length > 0) {
    const lines = tools.map((tool) => {
      const head = `- ${tool.name}: ${tool.status}${tool.status === 'failed' && tool.errorCode !== undefined ? ` (${tool.errorCode})` : ''}`
      if (!includeToolDetails) return head
      const details = [
        tool.input !== undefined ? `input: ${tool.input}` : '',
        tool.output !== undefined ? `result: ${tool.output}` : '',
      ].filter(part => part !== '').join('; ')
      return details === '' ? head : `${head} — ${details}`
    })
    blocks.push(`[Tool Activity]\n${lines.join('\n')}`)
  }
  return blocks.join('\n\n')
}

/** One redacted user/assistant exchange line ready for framing. */
export interface TranscriptPair {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

/** The bounded transcript handed to the model, plus its log attribution. */
export interface Transcript {
  readonly pairs: readonly TranscriptPair[]
  /** Bounded tool name/outcome summary (never raw arguments or outputs). */
  readonly toolActivity: readonly NextUpToolActivityEntry[]
  /** Bounded goal / plan-mode / todo context when present. */
  readonly context?: NextUpSessionContext
  readonly sourceMessageSeqs: readonly number[]
  readonly baseSeq: number
}

/** Keep the newest pairs while the budget lasts; always keep the newest one. */
function keepTail(pairs: readonly TranscriptPair[], budget: number): number {
  let remaining = budget
  let kept = 0
  for (const pair of [...pairs].reverse()) {
    const cost = pair.role.length + pair.text.length + 2
    if (cost > remaining && kept > 0) break
    kept += 1
    remaining -= cost
  }
  return Math.max(1, kept)
}

/**
 * Build the model-visible transcript from the retained fold state: user and
 * assistant pairs of the last `maxRecentTurns` completed turns (default 1 —
 * only the last completed turn's user input and assistant final answer),
 * tail-trimmed to `maxTranscriptChars`.
 *
 * The state arrives pre-redacted and pre-filtered from
 * `applyTranscriptProjection`; this function only bounds the window and the
 * character budget. Reading fold state — rather than scanning session history
 * — is what keeps the plugin clear of the deprecated synchronous history
 * readers.
 * @param state - the retained `nextUpTranscript` fold state.
 * @param maxRecentTurns - completed-turn tail to include (1 keeps only the last turn).
 * @param maxTranscriptChars - character budget for the kept tail.
 * @returns the bounded transcript, or `undefined` when the window holds no text.
 */
export function buildTranscript(
  state: NextUpTranscriptState,
  maxRecentTurns: number,
  maxTranscriptChars: number,
): Transcript | undefined {
  const lastTurn = state.lastCompletedTurn
  if (lastTurn === 0) return undefined
  const cutoffTurn = Math.max(1, lastTurn - Math.max(1, maxRecentTurns) + 1)
  const inWindow = state.entries.filter(entry => entry.turn >= cutoffTurn)
  if (inWindow.length === 0) return undefined
  const pairs: TranscriptPair[] = inWindow.map(entry => ({ role: entry.role, text: entry.text }))
  const sourceMessageSeqs = inWindow.map(entry => entry.seq)
  const keptCount = keepTail(pairs, Math.max(1, maxTranscriptChars))
  const kept = pairs.slice(pairs.length - keptCount)
  const keptSeqs = sourceMessageSeqs.slice(sourceMessageSeqs.length - keptCount)
  const windowTools = state.tools.filter(tool => tool.turn >= cutoffTurn)
  const toolActivity = windowTools.slice(Math.max(0, windowTools.length - MAX_PROMPT_TOOL_ENTRIES))
  const context = state.context
  const hasContext = context.goal !== null || context.planActive || context.todos.length > 0
  return {
    pairs: kept,
    toolActivity,
    ...(hasContext ? { context } : {}),
    sourceMessageSeqs: keptSeqs,
    // keptSeqs is a tail slice, so the newest retained seq is the baseSeq.
    baseSeq: keptSeqs[keptSeqs.length - 1] ?? 0,
  }
}

/**
 * Resolve the effective route: an explicit override wins for a member, and a
 * missing member falls back to the session's latest logged request route.
 * An override whose provider has no registered adapter is stale (a harness
 * upgrade can retire a provider name while the settings card keeps it), so the
 * whole override is dropped in favour of the session route.
 * @param ctx - context exposing the LLM adapter registry.
 * @param session - session whose logged request header supplies the fallback.
 * @param config - validated suggestion policy.
 * @returns the complete route, or throws when neither a configured pair nor a
 * logged session route supplies every member.
 */
function routeOf(
  ctx: Context,
  session: Session,
  config: ResolvedNextUpConfig,
): { readonly provider: string; readonly model: string } {
  const registered = new Set(ctx.llm.listProviders().map(info => info.id))
  const staleProvider = config.provider !== undefined && !registered.has(config.provider)
  const route = session.requestHeader()?.config
  const provider = staleProvider ? route?.provider : config.provider ?? route?.provider
  const model = staleProvider ? route?.model : config.model ?? route?.model
  if (provider !== undefined && model !== undefined && provider.length > 0 && model.length > 0) {
    return { provider, model }
  }
  throw new Error('nextup: no complete route is available; configure provider and model, or run a turn that logs a session route')
}

/** Translate terminal finish reasons into an auxiliary-call failure. */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'stop':
      return undefined
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message) as Error & { code?: string }
      error.code = finish.failure.code
      return error
    }
    case 'max-tokens':
      return new Error('nextup: suggestion output reached maxOutputTokens')
    case 'tool-calls':
      return new Error('nextup: suggestion model unexpectedly requested a tool')
    /* v8 ignore next 2 -- FinishReason is a closed five-member union; this default cannot be reached */
    default:
      return new Error(`nextup: unsupported finish reason "${String((finish as { kind?: unknown }).kind)}"`)
  }
}

/** One drained auxiliary call: its content blocks and terminal finish reason. */
interface DrainResult {
  readonly blocks: ReturnType<BlockAssembler['blocks']>
  readonly finish: FinishReason
}

/**
 * Whether a reply spent its output budget on reasoning and emitted no text.
 *
 * A genuine "stay silent" reply is a `stop` with an empty text block and no
 * reasoning; that stays a silent no-suggestion. Terminal errors and tool calls
 * are never masks for this miss — they remain failures.
 * @param result - one drained auxiliary call.
 * @returns true when a larger output budget is worth one retry.
 */
function isThinkingOnlyMiss(result: DrainResult): boolean {
  if (result.finish.kind !== 'stop' && result.finish.kind !== 'max-tokens') return false
  const hasText = result.blocks.some(block => block.type === 'text' && block.text.trim().length > 0)
  if (hasText) return false
  return result.blocks.some(block => block.type === 'reasoning') || result.finish.kind === 'max-tokens'
}

/** In-flight preview update delivered while candidate text streams in. */
export interface NextUpPreviewDraft {
  /** Seq of the last model-visible message the transcript was built from. */
  readonly baseSeq: number
  /** Candidate lines parsed from the partial stream so far. */
  readonly suggestions: readonly NextUpPreviewCandidate[]
  /** Exact auxiliary LLM route. */
  readonly route: { readonly provider: string; readonly model: string }
}

/** Leading list markers some models add despite the single-line/no-numbering prompt. */
const LIST_MARKER = /^\s*(?:\d+\s*[.)、:：]|[-*•·])\s*/u

/** Split raw multi-line output into non-empty candidate lines with markers stripped. */
function candidateLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map(line => line.replace(LIST_MARKER, '').trim())
    .filter(line => line.length > 0)
}

/** Advisory dimensions accepted inside an `A[category]:` / `P[category]:` prefix. */
const ADVISORY_CATEGORIES: ReadonlySet<NextUpAdvisoryCategory> = new Set([
  'correctness', 'tests', 'performance', 'security', 'stability', 'content', 'ux', 'maintainability', 'general',
])

/** Optional `F:` / `P:` / `A[category][L90]:` prefix used only in mixed mode. */
const MIXED_PREFIX = /^([FAP])(?:\[([A-Za-z-]+)\])?(?:\[L(\d{1,3})\])?\s*[:：\-]\s*(.*)$/iu

/** Normalize an untrusted category token; unknown/missing categories fall back to general. */
function advisoryCategory(raw: string | undefined): NextUpAdvisoryCategory {
  const value = (raw ?? '').toLowerCase()
  return ADVISORY_CATEGORIES.has(value as NextUpAdvisoryCategory)
    ? value as NextUpAdvisoryCategory
    : 'general'
}

/** Normalize an optional 0-100 leverage score; malformed values are ignored. */
function advisoryLeverage(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

/** Extract the candidate kind prefix (mixed mode) and the remaining body. */
function splitCandidateLine(line: string, mode: NextUpMode): {
  readonly text: string
  readonly kind: NextUpCandidateKind
  readonly category?: NextUpAdvisoryCategory
  readonly leverage?: number
} {
  if (mode !== 'mixed') return { text: line, kind: 'followup' }
  const match = MIXED_PREFIX.exec(line)
  if (match === null) return { text: line, kind: 'followup' }
  const marker = (match[1] ?? '').toUpperCase()
  if (marker === 'F') return { text: (match[4] ?? '').trim(), kind: 'followup' }
  const leverage = advisoryLeverage(match[3])
  const candidate = {
    text: (match[4] ?? '').trim(),
    kind: 'proactive' as const,
    category: advisoryCategory(match[2]),
  }
  return leverage === undefined ? candidate : { ...candidate, leverage }
}

/**
 * Parse the partial stream into preview candidates. Preview lines are cleaned
 * and capped exactly like final candidates, but the semantic filter is left to
 * the final pass so a still-growing line is not flickered out and back in.
 * @param raw - partial text received from text deltas so far.
 * @param maxCandidates - candidate cap.
 * @param maxChars - visible-character cap per candidate.
 * @returns ordered, de-duplicated candidate strings.
 */
export function previewCandidates(
  raw: string,
  maxCandidates: number,
  maxChars: number,
  mode: NextUpMode = 'followup',
): NextUpPreviewCandidate[] {
  const out: NextUpPreviewCandidate[] = []
  const seen = new Set<string>()
  for (const line of candidateLines(raw)) {
    const { text: body, kind, category, leverage } = splitCandidateLine(line, mode)
    const { text } = sanitizeSuggestion(body, maxChars)
    if (text.trim() === '') continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      text, kind,
      ...(kind === 'proactive' ? { category: category ?? 'general' } : {}),
      ...(kind === 'proactive' && leverage !== undefined ? { leverage } : {}),
    })
    if (out.length >= maxCandidates) break
  }
  return out
}

/**
 * Parse the complete model output into final, usable candidates. Cleaning is
 * applied before the semantic filter so verbose or meta replies are dropped
 * rather than truncated into a plausible-looking suggestion.
 * @param raw - complete generated text.
 * @param maxCandidates - candidate cap.
 * @param maxChars - visible-character cap per candidate.
 * @returns ordered, de-duplicated candidates.
 */
export function finalCandidates(
  raw: string,
  maxCandidates: number,
  maxChars: number,
  mode: NextUpMode = 'followup',
): NextUpCandidate[] {
  const out: NextUpCandidate[] = []
  const seen = new Set<string>()
  for (const line of candidateLines(raw)) {
    const { text: body, kind, category, leverage } = splitCandidateLine(line, mode)
    const cleaned = cleanSuggestion(body)
    if (cleaned.length === 0) continue
    if (kind === 'followup' ? shouldFilterSuggestion(cleaned) : shouldFilterProactiveSuggestion(cleaned)) continue
    const { text, truncated } = sanitizeSuggestion(cleaned, maxChars)
    if (text.trim() === '') continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      text,
      truncated,
      kind,
      ...(kind === 'proactive' ? { category: category ?? 'general' } : {}),
      ...(kind === 'proactive' && leverage !== undefined ? { leverage } : {}),
    })
    if (out.length >= maxCandidates) break
  }
  return out
}

/**
 * Generate candidates for a completed turn through the shared auxiliary LLM
 * call. The call streams; `onPreview` receives parsed candidate lines as they
 * arrive so the composer can show them before the final record is persisted.
 * @param ctx - context exposing the registered LLM service.
 * @param config - validated suggestion policy.
 * @param session - owning session log.
 * @param turn - completed turn whose completion this suggestion answers.
 * @param transcriptState - retained transcript fold state.
 * @param signal - cancellation forwarded to the auxiliary call.
 * @param onPreview - optional progressive preview callback (one per parsed change).
 * @param taskContext - optional normalized task context from the next-step board.
 * @returns the generated suggestion record, or `undefined` when the model
 * produced no usable suggestion (an empty or semantically rejectable reply —
 * the system prompt tells it to reply with nothing when the next step is not
 * obvious). Genuine failures throw. Persisting the result is the caller's job.
 */
export async function generateSuggestion(
  ctx: Context,
  config: ResolvedNextUpConfig,
  session: Session,
  turn: number,
  transcriptState: NextUpTranscriptState,
  signal: AbortSignal,
  onPreview?: (preview: NextUpPreviewDraft) => void,
  taskContext?: NextUpTaskContext,
): Promise<NextUpStorageRecord | undefined> {
  signal.throwIfAborted()
  const transcript = buildTranscript(transcriptState, config.maxRecentTurns ?? 1, config.maxTranscriptChars)
  if (transcript === undefined) {
    throw new Error('nextup: session has no model-visible transcript to suggest from')
  }
  const route = routeOf(ctx, session, config)
  const maxCandidates = config.maxCandidates ?? DEFAULT_CANDIDATES
  const mode = config.mode ?? 'mixed'
  // transcript.pairs is a suffix of the retained entries. Pass only its older
  // prefix as history: counting the same recent user row twice would distort
  // the four-user-message language window.
  const olderEntryCount = Math.max(0, transcriptState.entries.length - transcript.pairs.length)
  const language = suggestionLanguage(
    transcript.pairs,
    transcriptState.entries.slice(0, olderEntryCount).map(entry => ({ role: entry.role, text: entry.text })),
  )
  const system = systemPrompt(config.maxSuggestionChars, language, maxCandidates, mode)
  const framed = frameTranscript(
    transcript.pairs,
    transcript.toolActivity,
    mode !== 'followup',
    mode !== 'followup' ? transcript.context : undefined,
    mode !== 'followup' ? taskContext : undefined,
  )
  const inputBytes = Buffer.byteLength(framed, 'utf8')
  if (inputBytes > config.maxInputBytes) {
    throw new Error(`nextup: input is ${inputBytes} bytes, exceeding maxInputBytes ${config.maxInputBytes}`)
  }
  const messages: Message[] = [createUserMessage({
    content: [{ type: 'text', text: framed }],
    source: { kind: 'nextup', plugin: 'dsh-nextup', form: 'transcript' },
  })]
  using callDeadline = deadline(signal, config.timeoutMs, NEXTUP_TIMEOUT_CODE)
  const requestOptions = (reasoningOff: boolean, maxTokens: number): GenerateOptions => deepFreeze({
    provider: route.provider,
    model: route.model,
    messages,
    system,
    maxTokens,
    sessionId: session.id,
    purpose: NEXTUP_PURPOSE,
    ...(reasoningOff ? { reasoningEffort: NEXTUP_REASONING_EFFORT } : {}),
    signal: callDeadline.signal,
  })
  // The request is tried reasoning-off first (fast and cheap); a model whose
  // adapter rejects `off` (UNSUPPORTED_REASONING_EFFORT) retries without the
  // override so a suggestion still generates. The only durable trace of the
  // exchange is the suggestion record; the thinking-model fallback below is
  // the one case that reports a warning.
  callDeadline.signal.throwIfAborted()
  let streamedText = ''
  let lastPreviewKey = ''
  const emitPreview = (raw: string): void => {
    if (onPreview === undefined) return
    const suggestions = previewCandidates(raw, maxCandidates, config.maxSuggestionChars, mode)
    if (suggestions.length === 0) return
    const key = suggestions.join('\n')
    if (key === lastPreviewKey) return
    lastPreviewKey = key
    onPreview({ baseSeq: transcript.baseSeq, suggestions, route })
  }
  const drain = async (options: GenerateOptions): Promise<DrainResult> => {
    const assembler = new BlockAssembler()
    streamedText = ''
    for await (const chunk of ctx.llm.stream(options)) {
      callDeadline.signal.throwIfAborted()
      assembler.push(chunk)
      if (chunk.type === 'text-delta') {
        streamedText += chunk.text
        emitPreview(streamedText)
      }
    }
    callDeadline.signal.throwIfAborted()
    const result: DrainResult = { blocks: assembler.blocks(), finish: assembler.finish }
    const terminalError = finishError(result.finish)
    // A reasoning-only miss is handled by the retry below instead of failing
    // here, so the caller can inspect the blocks that explain the miss.
    if (terminalError !== undefined && !isThinkingOnlyMiss(result)) throw terminalError
    return result
  }
  let reasoningOff = true
  let result: DrainResult
  try {
    result = await drain(requestOptions(true, config.maxOutputTokens))
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code !== 'UNSUPPORTED_REASONING_EFFORT') throw error
    reasoningOff = false
    result = await drain(requestOptions(false, config.maxOutputTokens))
  }
  // A thinking model can consume the entire output budget on reasoning and
  // return no text. `off` cannot prevent that on every adapter, so retry once
  // with a larger budget — provider-agnostic, and visible instead of silent.
  if (isThinkingOnlyMiss(result)) {
    ctx.logger.warn('nextup: suggestion model returned reasoning-only output; retrying with a larger output budget')
    result = await drain(requestOptions(reasoningOff, config.maxOutputTokens * THINKING_RETRY_MAX_TOKENS_MULTIPLIER))
    if (isThinkingOnlyMiss(result)) {
      throw new Error('nextup: suggestion model returned reasoning-only output even with a larger output budget')
    }
  }
  const blocks = result.blocks
  if (blocks.some(block => block.type === 'tool-call')) {
    throw new Error('nextup: suggestion output must contain text only')
  }
  const assembledText = blocks
    .filter((block): block is Extract<(typeof blocks)[number], { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join(' ')
  // Prefer the raw streamed text for line splitting (block assembly joins
  // multiple text blocks with a space); fall back to the assembled blocks if a
  // provider emitted no text deltas.
  const rawText = streamedText.trim().length > 0 ? streamedText : assembledText
  const suggestions = finalCandidates(rawText, maxCandidates, config.maxSuggestionChars, mode)
  if (suggestions.length === 0) {
    // An empty or semantically rejectable reply is a normal "no suggestion"
    // (the prompt tells the model to stay silent when the next step is not
    // obvious), not a failure. Nothing reaches the log.
    return undefined
  }
  return {
    version: 2,
    turn,
    baseSeq: transcript.baseSeq,
    suggestions,
    route,
    acceptKey: config.acceptKey ?? 'Tab',
  }
}

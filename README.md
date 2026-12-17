# NextUp · next-step suggestions for DeepSeek Harness

[English](#english) | [中文](#中文)

> **Fork notice.** NextUp is a fork of [`studyzy/dsh-suggest-prompt`](https://github.com/studyzy/dsh-suggest-prompt) (MIT, Copyright (c) 2026 studyzy), extended for DSH 0.3.0-rc.2 with multi-candidate streaming, tool-activity context, candidate cycling, and local Desktop profile verification. The upstream project's single-suggestion ghost-text core, storage design (no session-log writes), and security hardening are retained.

## English

### What it does

After each completed agent turn, NextUp makes one bounded auxiliary model call and predicts up to three next prompts the user is likely to type. The top candidate appears as ghost text inside the composer; **Alt+↑ / Alt+↓** (or the **‹ 1/3 ›** controls in the composer toolbar) cycles candidates; **Tab** or the accept button fills the selected candidate into the editable draft and **never sends**. While the model is streaming, a partial preview is shown in the same ghost slot and acceptance is paused until the final record lands.

### v0.1 changes over upstream

- **Multi-candidate**: one call can return up to 5 (default 3) ordered candidates, stored as version-2 records; the toolbar shows `1/3` and prev/next controls.
- **Streaming preview**: candidate lines parsed from the live model stream are exposed through the plugin read route and rendered as a partial ghost (polled at 300 ms while streaming). The final sanitized list replaces the preview when the call settles.
- **Tool-activity context**: the host transcript fold now retains the tool call name and outcome (`called` / `ok` / `failed` + error code) for the recent window, and includes a bounded `[Tool Activity]` summary in the prompt. Raw tool arguments and raw outputs are never sent.
- **Configurable candidate count** in the Plugins page card (1–5, default 3), implemented as a live volatile config field.
- **DSH 0.3.0-rc.2**: engines and peer ranges target `>=0.3.0-rc.2 <0.4.0-0`; dev/test dependencies are pinned to 0.3.0-rc.2; verified in unit tests and loaded in the Desktop profile.
- **Display metadata**: package locale files (`locale/en.json`, `locale/zh.json`) and an original icon are exported for the DSH Plugins page.

### v0.2 mixed mode (prototype)

v0.1 only predicts the user's next message. v0.2 adds an opt-in **mixed** strategy while keeping the v0.1 behavior as the default:

- `mode: followup` (v0.2 default; v0.3 switched the default to mixed) — identical prompt, parsing, filtering and UI to v0.1. Switch back to this value to roll back.
- `mode: mixed` — one call returns up to `maxCandidates` typed lines:
  - `F:` **follow-up**: the v0.1 candidate (short, user-voiced, conservatively filtered).
  - `P:` **proactive**: a concrete next engineering step grounded in the conversation or tool activity; may be 1–2 sentences with a reason and uses a relaxed filter.
- Candidates now carry `kind: 'followup' | 'proactive'` (old records without `kind` remain readable as `followup`); streaming previews are typed too.
- The composer toolbar shows a kind badge when a mixed list contains proactive candidates: **Next step** / **Improvement** (中文：**下一步** / **改进建议**). Accepting still only fills the editable draft.
- The plugin card (and `cordis.patch.yml`) exposes **Suggestion mode** to switch between follow-up-only and mixed.

Design notes and limitations: [docs/v0.2-mixed-mode.md](docs/v0.2-mixed-mode.md).

### v0.3 advisor-led mixed mode

The shipped default is now advisor-led `mixed` mode; v0.2 mixed was still mostly predicting the next prompt and hid proactive candidates. v0.3 changes the prompt, context and UI:

- **Senior advisor prompt**: reviews the latest answer/work across correctness, tests, performance, security, stability, content, UX and maintainability; outputs `A[category]: <action + reason/evidence + verification>` candidates (1–3 sentences) ordered by impact, plus an optional single `F:` follow-up. At least one A line is requested whenever meaningful improvement is possible; nothing is forced when no grounded improvement exists.
- **Always-visible advice**: a new strip above the composer (`conversation.input.dock`) lists proactive candidates with category labels (Security / Performance / Content / Stability …); clicking fills the editable draft (never sends). Hidden for follow-up-only results, non-empty drafts, running agents, or streaming previews.
- **Richer context in mixed mode**: bounded (300-char, secret-redacted) tool input/result excerpts are included in the `[Tool Activity]` section; follow-up mode still sends only tool names/outcomes. Defaults raised: `maxRecentTurns: 2`, `maxTranscriptChars: 10000`, `maxInputBytes: 40000`, `maxOutputTokens: 800`, `maxSuggestionChars: 360`.
- **Rollback**: set `mode: followup` to restore the conservative v0.1 predictor. Old stored records without `kind`/`category` remain readable.

Design notes and limits: [docs/v0.3-advisor-mode.md](docs/v0.3-advisor-mode.md).

### v0.4 session-aware advisor (batch 1)

- **Session context in mixed mode**: the transcript fold now retains bounded, redacted goal (objective/phase), plan-mode flag and latest todo list from `goal/change`, `plan/mode` and `todo/write`; the framed request includes `[Goal]`, `[Plan Mode]` and `[Todo List]` before the conversation. Followup mode stays v0.1-compatible.
- **Dismissible advice strip**: the advisor strip has a Dismiss button; it hides for the current suggestion and returns automatically when a newer suggestion arrives. Clicking advice still only fills the draft.
- **Transcript state version 4**; context is secret-redacted, control-stripped, capped at 280 chars for the goal, 12 todo items and 160 chars per todo; unclosed quotes use the withheld placeholder.
- **Goal-driven task context (batch 2)**: `/api/nextup` and `/api/nextup/generate` accept an optional `taskContext` (title, goal, current milestone, acceptance criteria, unfinished subtasks, todo counts and numeric progress); it is normalized, redacted, bounded and kept in memory per session. Mixed mode adds a `[Task Context]` block that outranks `[Goal]`/`[Todo List]` and requires the first candidate to be the next action toward the current milestone with an explicit completion criterion.
- Grounding/dedupe, diff/project context and suggestion chips remain scheduled for later batches.

Design notes: [docs/v0.4-advisor-context.md](docs/v0.4-advisor-context.md).

### v0.5 highest-leverage next step

- **Investment-first ranking**: mixed mode now asks the model to silently compare at least three candidate actions and keep only the highest-leverage tier, judged by expected value (goal/milestone progress, unblocking, major risk/rework, user-visible outcome, effort) instead of review-dimension coverage.
- **One top pick, no quota**: the former "must include at least one A line" requirement is gone. The first A line is explicitly the top-1 highest-leverage next step, must say why it is the most worthwhile investment now, and must include a verifiable completion criterion. The advisor defaults to one top pick and adds another A only for a genuinely comparable high-leverage alternative.
- **Low-leverage work is not filler**: edge-case robustness tests, naming/formatting and small refactors are omitted by default unless they directly block the current milestone or are a required acceptance step.
- **Scored ranking**: every A line carries an explicit 0–100 leverage score (`A[category][L95]: ...`). The parser validates it as optional `leverage`, records persist it, and the composer strip sorts proactive candidates by that score instead of array position; the highest-scoring candidate gets the "Highest-leverage" / "最值得投入" badge. Old records without a score get no badge.
- **Tie and missing-score boundaries**: equal top scores keep their original `suggestions` order (earlier index wins the single badge). In a partially scored list, scored candidates sort ahead of unscored ones by score (unscored items keep their relative order) and cannot win the badge.
- **Honest no-high-value fallback**: if no candidate reaches the highest-leverage bar, the advisor does not pad with low-value fixes. It either proposes another high-value development direction/content or returns one unscored note: “目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。” (English: "No high-value investment direction is available right now; you can proceed with a low-priority edge-case robustness batch.") The note has no top-pick badge.
- **Shared ranking for default selection**: the ghost, toolbar controls and advisor strip all rank the same way before candidate selection; default index 0 is the highest-leverage candidate. If all candidates are unscored the original array order remains default (no badge). The direction fallback note is a non-button advisor note outside the selectable list; with only a fallback there is no ghost and the toolbar offers “Suggest” instead of “Accept”.

Design notes: [docs/v0.5-high-leverage-next-step.md](docs/v0.5-high-leverage-next-step.md).

### v0.6 evaluation pilot (in progress)

- Added a reproducible blind comparison runner (scripts/eval-highest-leverage.mjs) with six fixed scenarios, a v0.5 highest-leverage treatment (task context + top pick by leverage) and a v0.1 follow-up baseline, judged twice with reversed order.
- First local Ollama pilot: 6/6 valid, 6 wins, 0 losses, 0 ties; mean judge worth-it score 8.58 vs 3.75, with 2.08 s vs 0.40 s latency and 1,179.5 vs 472.2 mean prompt tokens. This is a small same-model-judge pilot, not proof: it needs an independent judge, length-controlled baseline and real feedback data. Details: [docs/v0.6-evaluation-pilot.md](docs/v0.6-evaluation-pilot.md).
- Independent judge follow-up: the same six blind pairs were judged by DeepSeek-V4.1-Flash in two separate passes with opposite A/B label orders. NextUp won 6/6 and 6/6 (means 9.00 vs 4.17 and 8.83 vs 4.17; combined 12/12, order-consistent). This addresses same-model bias, not the n=6 or length-confounding limits.
- Equal-detail follow-up: 30 scenarios (26 normal + 4 fallback controls). Against the v0.4 coverage-review prompt with the same task context/detail requirement, the 23 valid pairs were 7 NextUp wins / 4 losses / 12 ties (mean 7.39 vs 6.93); all 4 fallback controls emitted the honest note. The earlier 6-0 lead was mostly against a weak short baseline; see [docs/v0.6-legacy-baseline.md](docs/v0.6-legacy-baseline.md).
- Prompt iteration from that feedback: mixed prompts now prefer a complete verifiable outcome and fold cheap measurement/verification into the action instead of stopping at pure preparation. On the same 30 scenarios the valid pairs went 15 wins / 0 losses / 9 ties (24 valid; mean 7.65 vs 5.77; candidate lengths now 187.5 vs 186.6); 4/4 controls still fall back honestly. Same-set overfit risk remains — needs a fresh holdout. See [docs/v0.6-prompt-iteration.md](docs/v0.6-prompt-iteration.md).
- Fresh holdout confirmation: a new 16 normal + 3 fallback-control set was frozen (commit 28e3817) after the prompt froze. Local qwen4: 12 wins / 1 loss / 2 ties (15 valid); independent DeepSeek: 11 wins / 1 loss / 4 ties after opposite-order consistency. **Fallback controls 2/3: one failed expectation** — the “waiting on auditor” case produced a scored pre-audit checklist instead of fallback. This is recorded as an accepted open limitation in the evidence ledger. Stronger evidence, still not proof; see [docs/v0.6-holdout.md](docs/v0.6-holdout.md).
- Evidence ledger: the full evidence chain, feedback loop status and limits are summarized in [docs/v0.6-evidence-ledger.md](docs/v0.6-evidence-ledger.md).
- No-Goal/no-Task-Context controls: five short transcripts with no Goal, milestone, acceptance criteria or Task Context assert that the mixed prompt assigns no leverage score and does not pick a nearest-neighbour test patch. The new highest-priority missing-Goal branch returns exactly one unscored A[general] asking for the goal; controls are now 5/5. See [docs/v0.6-no-goal-controls.md](docs/v0.6-no-goal-controls.md).
- Feedback capture is wired: accepted/dismissed implicit signals and explicit worth-it/not-worth-it buttons on the scored top pick POST to /api/nextup/feedback. The host re-reads the stored suggestion, validates turn/baseSeq/candidate index, and stores canonical feedback rows in an additive plugin-domain table (never the session log). Details: [docs/v0.6-feedback-capture.md](docs/v0.6-feedback-capture.md).
- Feedback summary CLI: node scripts/summarize-nextup-feedback.mjs reads and validates feedback plus exposure rows and prints signal counts, worth-it rate, accepted candidate indexes, leverage buckets, and accepted/exposed rates when logged candidate exposures exist.

### v0.7 standalone core (in progress)

- DSH-free boundary: `src/prompt.ts` now owns the prompt builders, transcript framing, language heuristic and candidate parser; `src/sanitize.ts` owns shared quote-withholding; `src/standalone.ts` builds prompts from a plain work snapshot with optional Goal/Task Context and feedback calibration block.
- Adapters: `scripts/nextup-cli.mjs` (prompt / parse / suggest) and `scripts/nextup-mcp.mjs` (stdio MCP `nextup_prompt` / `nextup_suggest`). A copied-src, zod-only isolation test proves the standalone path has no DSH runtime dependency.
- Host feedback calibration: both automatic and manual mixed generation now read feedback rows, summarize them, and append a descriptive `[Feedback Calibration]` weak-prior block; no block when rows are empty and no calibration in followup mode. See [docs/v0.7-feedback-calibration.md](docs/v0.7-feedback-calibration.md).
- Board progress ledger: the host persists normalized Task Context snapshot deltas per session in the nextup storage domain (bounded, deduped) and adds a `[Board Progress]` block to mixed prompts only; clearing Task Context hides the block. See [docs/v0.7-progress-ledger.md](docs/v0.7-progress-ledger.md).
- Exposure denominator: after every persisted suggestion the host writes one `exposure` row per generated candidate (display rank/category/leverage/selectable), and the feedback summary reports accepted/exposed rates overall/by leverage bucket/by category. The summary includes a legacy-excluded headline rate (also `overall.acceptedRate`), explicit `legacyAccepted`/`unbackedAccepted`, and by-session cohorts. New exposures remain matched after later suggestion records overwrite the session record. Reproducible gate evidence: [tests/fixtures/exposure-gate-snapshot.json](tests/fixtures/exposure-gate-snapshot.json), asserted via `pnpm verify:exposure:fixture` (also run by `pnpm check`); it includes negative fixtures for recoverable, other and legacyAccepted-missing cases. `pnpm verify:exposure:smoke` adds a permanent CI temp-dir negative smoke for the live CLI (recoverable/other) plus red regression checks (structured failureCodes dropped separately for other and recoverable) requiring smoke exit 1 after validating wrapper JSON/failureCodes exactly; a wrapper-syntax-error path is tested too; also run by `pnpm check`. Live counters are intentionally not quoted because they drift with local data. The post-gate observation protocol (default formal window `v0.7-post-legacy-2026-12-17` plus `--window` for W1, representativeness thresholds, seen-visibility check, top-level blockers/known limits, and ranking conclusion rules) is [docs/v0.7-real-data-observation.md](docs/v0.7-real-data-observation.md); run `pnpm observe:nextup` for the report; `pnpm verify:observation:snapshot` replays the frozen real snapshot for the conflict (W1) vs clean (W2) check and displayAck counterfactual. See [docs/v0.7-exposure-denominator.md](docs/v0.7-exposure-denominator.md).
- Overall v0.7 loop evidence and limits: [docs/v0.7-loop-evidence.md](docs/v0.7-loop-evidence.md). Still pending: statistical feedback calibration of ranking.

### Install

Local checkout (linked bundle; verified in the Desktop profile through the DSH plugin manager):

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-nextup
```

Or from the DSH Desktop UI: **Plugins → Add plugin**, then point at the package. After installing or rebuilding the client half, refresh the page or restart the app so the newly built `lib/client.js` is loaded. Host-side config changes via the plugin card take effect on the next completed turn.

### First run after an upgrade (existing NextUp data)

Exposure logging starts with v0.7. If the local store already contains feedback or old suggestions, run these two commands once from the checkout before relying on the accepted/exposed summary:

```sh
node scripts/backfill-nextup-exposures.mjs
node scripts/summarize-nextup-feedback.mjs
```

The first command reads the newest stored suggestion per session (honouring `DSH_HOME`) and writes its real candidate list into the exposure denominator, so a new environment does not show a misleading null `acceptedRate`. It is idempotent; older overwritten suggestion records stay unbacked and appear only in `acceptedSignals`/`unbackedAccepted` — no denominator is invented. A fresh install reports zero work. The report also prints `unbackedAcceptedBefore` / `unbackedAcceptedAfter` with `byCause` (recoverable, overwritten, missing-suggestion-record, candidate-not-found, other) so missing suggestion records are explicit. `pnpm verify:exposure` runs inside `pnpm check`: it executes the summary against the real store and fails if a backfill is still needed or any unbacked accepted lacks a legacy cause; a store with no feedback is skipped. Details: [docs/v0.7-exposure-denominator.md](docs/v0.7-exposure-denominator.md).

### Use

1. Complete a normal agent turn and leave the draft empty while the agent is idle. A ghost suggestion appears in the composer.
2. **Tab** (or the accept button) fills the selected candidate into the draft; edit freely before sending. **Alt+↑/↓** cycles candidates; **Esc** is not captured by this plugin.
3. While a preview is streaming (data attribute `data-nextup-streaming`), the ghost shows partial candidates; acceptance is disabled until the final suggestion lands.
4. The composer toolbar button generates a suggestion on demand when none exists and the draft is empty.
5. Settings for candidate count, provider/model route, and accept shortcut live on the **Plugins page** under **NextUp suggestions** (also reachable as a `settings.section`).

### Configuration (bundle patch defaults)

| Field | Default | Meaning |
| --- | ---: | --- |
| `maxCandidates` | 3 | Ordered candidates requested per completed turn (1–5; 1 restores single-line behaviour). |
| `mode` | `mixed` | Advisor-led mixed mode (proactive `A[category]:` + optional `F:` follow-up); `followup` restores the conservative v0.1 predictor. |
| `maxRecentTurns` | 2 | Completed turns included in the transcript window (fold retains up to 4). |
| `maxTranscriptChars` | 10000 | Character budget for the retained transcript pairs. |
| `maxInputBytes` | 40000 | UTF-8 byte cap for the framed prompt before the call is refused. |
| `maxOutputTokens` | 800 | Output-token budget for the auxiliary call. |
| `timeoutMs` | 60000 | End-to-end deadline for the auxiliary call. |
| `maxSuggestionChars` | 360 | Per-candidate visible-character cap. |
| `provider` / `model` | unset | Optional route override; each member falls back to the session's latest logged route. |
| `acceptKey` | `Tab` | Shortcut that fills the selected candidate into the draft. |

Tool-activity summaries are included automatically (up to the 24 most recent calls in the retained window). In mixed mode, bounded redacted tool input/result excerpts are also included; follow-up mode keeps names and outcomes only.

### Privacy and limits

- Each completed turn (or manual request) makes one bounded auxiliary call, using the configured route (session route by default) and consuming that model's tokens. If the model rejects the reasoning-off setting or returns reasoning-only output, up to two bounded retries can follow (at most three calls). If the route can't be resolved or the call fails, no suggestion is shown.
- Sent to the model: up to `maxRecentTurns` recent user/assistant pairs (redacted for common secret shapes) and the bounded tool-activity summary. In mixed mode this also includes bounded (300-char) secret-redacted excerpts of tool arguments and result text so advice can be grounded; follow-up mode sends names/outcomes/error codes only. Not sent: system prompts, reasoning traces, attachment bytes.
- Nothing is written to the session log. Suggestions live in the plugin's own storage domain (`<dshHome>/storages/nextup/sessions/`), and the browser reads them over the plugin-owned `/api/nextup` route.
- Streaming is implemented as progressive polling of a host-side preview buffer, not as a browser SSE channel.
- No candidate chips under assistant replies in v0.1 (composer ghost + toolbar cycling only). Web GUI / Desktop web surface only (no TUI equivalent).
- MIT License. Upstream copyright and license notice preserved in `LICENSE`.

## 中文

### 功能

每轮对话完成后，NextUp 发起一次有界的辅助模型调用，预测最多三条用户接下来可能输入的提示词。首选候选以幽灵文字显示在输入框中；**Alt+↑ / Alt+↓**（或输入框工具栏的 **‹ 1/3 ›**）切换候选；**Tab** 或「采纳」按钮将当前候选填入可编辑草稿，**绝不自动发送**。生成过程中会在同一位置显示流式预览，最终结果落盘前不可采纳。

### 相对上游的 v0.1 变化

- **多候选**：一次调用最多生成 5 条（默认 3）有序候选，以 version-2 记录保存；工具栏显示 `1/3` 与上一条/下一条按钮。
- **流式预览**：宿主从模型流式输出中逐行解析候选，经插件读取路由提供给浏览器（生成期间 300ms 轮询），以半成品幽灵文字渐进显示；调用结束后由最终清洗后的候选列表替换。
- **工具活动上下文**：转录折叠新增工具调用的名称与结果状态（`called` / `ok` / `failed` + 错误码），并在提示词中附带最多 24 条的有界 `[Tool Activity]` 摘要；**不发送**工具原始参数与原始输出。
- **候选数可配置**：插件页卡片可设 1–5（默认 3），为可实时生效的 volatile 配置项。
- **DSH 0.3.0-rc.2**：`engines.dsh` 与 peer 范围改为 `>=0.3.0-rc.2 <0.4.0-0`；开发/测试依赖升级至 0.3.0-rc.2；单元测试通过，并在 Desktop profile 中加载为 active。
- **展示元数据**：导出 `locale/en.json`、`locale/zh.json` 与原创图标，供 DSH 插件页使用。

### v0.2 混合模式（原型）

v0.1 只预测用户下一句；v0.2 增加可选的 **mixed** 策略，默认仍保持 v0.1 行为：

- `mode: followup`（v0.2 默认；v0.3 已改为 mixed）——提示词、解析、过滤和 UI 与 v0.1 完全一致；改回该值即可回退。
- `mode: mixed`——一次调用返回最多 `maxCandidates` 条带类型的候选：
  - `F:` **下一步追问**：v0.1 候选（短句、用户口吻、保守过滤）。
  - `P:` **主动改进**：基于对话或工具活动的具体工程下一步；可为 1–2 句并带理由，使用放宽的过滤规则。
- 候选新增可选 `kind: 'followup' | 'proactive'`（旧记录缺省按 `followup` 读取）；流式预览同样带类型。
- 当候选列表包含主动改进时，输入框工具栏显示类型标签 **Next step** / **Improvement**（中文 **下一步** / **改进建议**）；采纳仍只填入可编辑草稿。
- 插件卡片（及 `cordis.patch.yml`）提供 **建议模式 / Suggestion mode** 在「仅下一步」与「混合」之间切换。

设计说明与限制：[docs/v0.2-mixed-mode.md](docs/v0.2-mixed-mode.md)。

### v0.3 顾问式混合模式

当前默认模式改为顾问式 `mixed`（v0.2 的 mixed 仍偏预测下一句、主动建议藏在切换后）。v0.3 改动：

- **资深开发顾问 prompt**：从 correctness、tests、performance、security、stability、content、ux、maintainability 维度审阅最新回答/工作，输出 `A[category]: <动作 + 依据 + 验证方式>`（1–3 句、按影响排序），可选最多一条 `F:`；只要工作有实质改进空间就要求至少一条 A 行，没有可靠建议则不硬凑。
- **始终可见的建议条**：新增 `conversation.input.dock` 槽位建议栏，列出带分类标签（正确性/测试/性能/安全/稳定性/内容/用户体验/可维护性）的主动建议；点击只填入可编辑草稿、不自动发送。在仅下一步结果、草稿非空、运行中、流式生成时隐藏。
- **更丰富上下文（仅 mixed）**：`[Tool Activity]` 增加工具参数与结果的有界（300 字符）脱敏摘要；followup 模式仍只发工具名/结果状态。默认值提高：`maxRecentTurns: 2`、`maxTranscriptChars: 10000`、`maxInputBytes: 40000`、`maxOutputTokens: 800`、`maxSuggestionChars: 360`。
- **可回退**：设置 `mode: followup` 即回到 v0.1 保守预测；旧记录缺少 `kind`/`category` 仍可读取。

设计说明与限制：[docs/v0.3-advisor-mode.md](docs/v0.3-advisor-mode.md)。

### v0.4 会话感知顾问（第 1 批）

- **mixed 模式上下文**：转录折叠现在保留有界、脱敏的目标（objective/phase）、计划模式标志和最新待办列表（来自 `goal/change`、`plan/mode`、`todo/write`）；请求在对话前包含 `[Goal]`、`[Plan Mode]`、`[Todo List]`。followup 模式保持 v0.1 兼容。
- **建议条可隐藏**：建议条新增「隐藏建议」按钮，仅在当前建议下隐藏；新建议到来时自动恢复。点击建议仍只填草稿、不发送。
- **转录状态版本 4**：上下文经密钥脱敏、控制字符清理并限制长度（目标 280 字符、最多 12 条待办、每条 160 字符）；未闭合引号使用占位符。
- **目标驱动任务上下文（第 2 批）**：`/api/nextup` 与 `/api/nextup/generate` 接受可选 `taskContext`（标题、目标、当前里程碑、验收条件、未完成子任务、待办计数与数值进度），经归一化、脱敏、限长后按会话保存在内存。mixed 模式的 `[Task Context]` 块优先于 `[Goal]`/`[Todo List]`，要求第一条候选必须是推进当前里程碑的下一步动作并写明完成标准。
- grounding/去重、diff/项目指令上下文和建议 chips 仍留在后续批次。

设计说明：[docs/v0.4-advisor-context.md](docs/v0.4-advisor-context.md)。

### v0.5 最高杠杆下一步

- **投资优先级排序**：mixed 模式要求模型先在内部比较至少 3 个候选动作，按预期价值（目标/里程碑推进、解除阻塞、重大风险/返工、用户可见结果、投入成本）只保留最高杠杆档位，不再按评审维度逐项覆盖。
- **一个首选，不凑数**：取消“必须至少给出一条 A 行”的配额。第一条 A 明确是本轮 top-1 最高杠杆下一步，必须说明为什么现在最值得投入并写出可验证的完成标准；默认只输出 1 条首选，只有同档高价值备选才追加。
- **低杠杆事项不占位置**：边缘健壮性补测、命名/格式、小型重构默认不输出，除非它直接阻塞当前里程碑或就是必需的验收步骤。
- **显式杠杆分**：每条 A 行在 category 后带 0–100 的 `[L数字]` 杠杆分（如 `A[category][L95]: ...`）。解析、存储和浏览器校验都保留可选 `leverage`；建议条按杠杆分而非数组位置排序，并把「最值得投入」/「Highest-leverage」徽标授予最高分候选。旧记录没有分数时不显示徽标。
- **边界规则**：并列最高分按原 `suggestions` 数组顺序取更靠前的一条；部分候选缺分时，有分候选按分数排在无分候选之前（无分项保持原相对顺序），无分项不会获得徽标。
- **没有高价值候选时的说明**：不会硬凑低价值补测或把一个低价值事项拆成反复提醒；若没有其他高价值开发方向/内容，返回一条无 `leverage` 的 `A[general]:` 说明：“目前方向没有高价值投入方向，可先进行低优先级的边缘健壮性补测。”该说明不显示“最值得投入”徽标。
- **默认选中使用同一排序**：ghost、工具栏和 advisor 条共用同一排名，默认 index 0 是最高杠杆候选。全无分时保留原数组顺序作为默认（无徽标）。方向 fallback 说明不属于可选中候选列表：advisor 条用非按钮 note 展示，ghost/工具栏会忽略它；只有 fallback 时没有 ghost，工具栏显示“生成建议”而不是“采纳”。

设计说明：[docs/v0.5-high-leverage-next-step.md](docs/v0.5-high-leverage-next-step.md)。

### v0.6 评测 pilot（进行中）

- 新增可复现盲评比对 runner（scripts/eval-highest-leverage.mjs）：6 个固定场景，v0.5 最高杠杆处理组（任务上下文 + 按杠杆分取首选）对比 v0.1 follow-up 基线，并交换展示顺序盲评两次。
- 本地 Ollama 首次 pilot：6/6 有效，6 胜 0 负 0 平；平均“值得投入”评分 8.58 对 3.75，平均延迟 2.08 秒 对 0.40 秒，prompt token 1179.5 对 472.2。但这是小样本、同模型裁判的 pilot，不能算证明：还需独立裁判、等详细度基线和真实反馈数据。详见 [docs/v0.6-evaluation-pilot.md](docs/v0.6-evaluation-pilot.md)。
- 独立裁判复评：同一批 6 个盲评对由 DeepSeek-V4.1-Flash 独立跑两次、两次 A/B 标签顺序完全相反。NextUp 均为 6/6 胜（均分 9.00 对 4.17、8.83 对 4.17；合并 12/12，且顺序一致）。这缓解了同模型裁判偏差，但 n=6 和“候选更长”的混杂仍未解决。
- 等详细度基线复测：30 个场景（26 正常 + 4 fallback 控制）。对使用相同任务上下文与详细度要求的 v0.4 coverage-review prompt，23 个有效对为 7 胜 / 4 负 / 12 平（均分 7.39 对 6.93）；4 个 fallback 控制全部正确返回无高价值说明。先前 6-0 的领先主要来自弱短基线；详见 [docs/v0.6-legacy-baseline.md](docs/v0.6-legacy-baseline.md)。
- 按负反馈修订 prompt：mixed prompt 现在优先给出可验证的完整结果，并把便宜的测量/验证并入同一动作，不再只停在纯准备步骤。同一 30 个场景复测：24 个有效对为 15 胜 / 0 负 / 9 平（均分 7.65 对 5.77；候选长度 187.5 对 186.6）；4/4 fallback 控制仍正确。同一批场景上诊断并验证仍有 overfit 风险，还需全新 holdout。详见 [docs/v0.6-prompt-iteration.md](docs/v0.6-prompt-iteration.md)。
- 新 holdout 确认：prompt 冻结后先提交全新的 16 正常 + 3 fallback 控制场景（commit 28e3817）。本地 qwen4：12 胜 / 1 负 / 2 平（15 有效）；独立 DeepSeek 经正反顺序一致性合并后：11 胜 / 1 负 / 4 平。**fallback 控制 2/3：有一项未达预期**——一个“等待外部审计”的场景给出了带分的“预审清单”而不是 fallback；证据总账把它记为已接受的未解决限制。证据更强但仍非证明；详见 [docs/v0.6-holdout.md](docs/v0.6-holdout.md)。
- 证据总账：完整证据链、反馈闭环状态与限制汇总在 [docs/v0.6-evidence-ledger.md](docs/v0.6-evidence-ledger.md)。
- 无 Goal/无 Task Context 对照组：5 段没有 Goal、milestone、验收标准或 Task Context 的短 transcript，断言 mixed prompt 不会给出杠杆分，也不会把最近邻测试修补当作首选。新增的最高优先级缺目标分支只输出一条不带分的 A[general] 并请用户补充目标；对照现在 5/5 通过。详见 [docs/v0.6-no-goal-controls.md](docs/v0.6-no-goal-controls.md)。
- 反馈采集已接上：采纳/隐藏的隐式反馈，以及给最高分首选的“值得/不值得”按钮，都 POST 到 /api/nextup/feedback。宿主重新读取已存建议，校验 turn/baseSeq/candidate index，并把规范化的反馈写入插件域的新增表（不写会话日志）。详见 [docs/v0.6-feedback-capture.md](docs/v0.6-feedback-capture.md)。
- 反馈汇总 CLI：node scripts/summarize-nextup-feedback.mjs 读取并校验反馈行与 exposure 行，输出各信号计数、值得投入比例、被采纳候选索引与杠杆分桶，以及 accepted/exposed 接受率。

### v0.7 解耦核心（进行中）

- 无 DSH 运行时依赖的 prompt 核心已抽到 `src/prompt.ts`，`src/standalone.ts` 接受纯 JSON 工作快照（transcript / Goal 上下文 / Task Context / 反馈校准行）；`scripts/nextup-cli.mjs` 和 stdio MCP `scripts/nextup-mcp.mjs` 复用同一核心。
- 验证：把 `src` 复制到临时目录并只带入 `zod` 依赖（无 `@deepseek-ai/*`）仍可 import 并构建 prompt；21 个测试文件 / 370 个测试通过。host mixed 生成现已读取反馈聚合并附加 `[Feedback Calibration]` 弱先验块；看板进度快照差分也持久化到 `progress` 表并附加 `[Board Progress]`，standalone snapshot 也接受该 ledger。待做：真实反馈数据与排序校准。观测协议与可执行报告见 [docs/v0.7-real-data-observation.md](docs/v0.7-real-data-observation.md)，运行 `pnpm observe:nextup`。详见 [docs/v0.7-progress-ledger.md](docs/v0.7-progress-ledger.md)。

### 安装

本地 checkout（linked bundle，已通过 DSH 插件管理器在 Desktop profile 验证激活）：

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-nextup
```

或在 DSH Desktop 的 **插件 → 添加插件** 中指向该包。安装或重新构建客户端后请刷新页面或重启应用以加载新的 `lib/client.js`；通过卡片修改的宿主配置在下一个完成轮次生效。

### 首次运行（升级已有数据）

曝光记录从 v0.7 才开始写入。如果本地已经存有反馈或旧建议，请在 checkout 中先执行下面两条命令，再查看 accepted/exposed 汇总：

```sh
node scripts/backfill-nextup-exposures.mjs
node scripts/summarize-nextup-feedback.mjs
```

第一条命令会读取每个 session 最新保留的 suggestion record（遵循 `DSH_HOME`），把真实候选列表回填到 exposure 分母，避免新环境把 `acceptedRate` 误显示为 null。命令幂等；更早被覆盖的 suggestion record 仍是无 exposure 的 unbacked，只计入 `acceptedSignals`/`unbackedAccepted`，不会臆造分母。全新安装会报告零工作量。报告同时打印 `unbackedAcceptedBefore` / `unbackedAcceptedAfter` 及 `byCause`（recoverable / overwritten / missing-suggestion-record / candidate-not-found / other），明确哪些 accepted 可回填、哪些已因覆盖不可恢复。`pnpm verify:exposure` 已纳入 `pnpm check`：它对真实本地数据运行 summary，若仍待回填或存在没有 legacy 归因的 unbacked accepted 就失败；没有任何反馈的全新环境跳过。`pnpm verify:exposure:smoke` 也是常驻 CI 门：在临时目录写坏 recoverable/other 数据并运行真实 live CLI，要求 exit 1 且打印对应归因；它和 fixture gate 一起让三类归因缺口无需人工篡改即可复核。详见 [docs/v0.7-exposure-denominator.md](docs/v0.7-exposure-denominator.md)。

### 使用

1. 完成普通对话轮次，并在智能体空闲、草稿为空时等待幽灵建议出现。
2. **Tab**（或采纳按钮）把当前候选填入草稿，发送前可继续编辑；**Alt+↑/↓** 切换候选。
3. 生成期间幽灵区显示流式预览；完成前 Tab 不会采纳。
4. 输入框工具栏按钮可在无建议且草稿为空时手动生成。
5. 候选数、模型路由、采纳快捷键位于 **插件页** 的 **NextUp 下一步建议**（同时注册为 `settings.section`）。

### 隐私与限制

- 每个完成轮次（或手动请求）发起一次有界辅助模型调用，默认跟随会话路由并消耗该模型 token；若模型不支持关闭推理或只返回推理内容，最多再进行两次有界重试（总计最多三次调用）。路由解析失败或调用失败时不显示建议。
- 发送给模型：最近至多 `maxRecentTurns` 轮的 user/assistant 文本（按常见密钥形态脱敏）+ 有界的工具活动摘要。mixed 模式下还包含有界（300 字符）、脱敏后的工具参数与结果文本摘要，用于生成有依据的建议；followup 模式仍只发工具名/状态/错误码。不发送：系统提示词、推理过程、附件字节。
- **零会话日志写入**；建议保存在插件自己的数据域 `<dshHome>/storages/nextup/sessions/`，浏览器经插件自有路由 `/api/nextup` 读取。
- 流式采用宿主侧预览缓冲的渐进轮询，不是浏览器 SSE。
- v0.1 暂无回复下方候选 chips（仅输入框幽灵 + 工具栏切换）；仅 Web GUI / Desktop Web 面，无 TUI。
- MIT 许可，保留上游版权与许可声明（见 `LICENSE`）。

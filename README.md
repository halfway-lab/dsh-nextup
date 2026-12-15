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

- `mode: followup` (default) — identical prompt, parsing, filtering and UI to v0.1. Switch back to this value to roll back.
- `mode: mixed` — one call returns up to `maxCandidates` typed lines:
  - `F:` **follow-up**: the v0.1 candidate (short, user-voiced, conservatively filtered).
  - `P:` **proactive**: a concrete next engineering step grounded in the conversation or tool activity; may be 1–2 sentences with a reason and uses a relaxed filter.
- Candidates now carry `kind: 'followup' | 'proactive'` (old records without `kind` remain readable as `followup`); streaming previews are typed too.
- The composer toolbar shows a kind badge when a mixed list contains proactive candidates: **Next step** / **Improvement** (中文：**下一步** / **改进建议**). Accepting still only fills the editable draft.
- The plugin card (and `cordis.patch.yml`) exposes **Suggestion mode** to switch between follow-up-only and mixed.

Design notes and limitations: [docs/v0.2-mixed-mode.md](docs/v0.2-mixed-mode.md).

### Install

Local checkout (linked bundle; verified in the Desktop profile through the DSH plugin manager):

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-nextup
```

Or from the DSH Desktop UI: **Plugins → Add plugin**, then point at the package. After installing or rebuilding the client half, refresh the page or restart the app so the newly built `lib/client.js` is loaded. Host-side config changes via the plugin card take effect on the next completed turn.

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
| `mode` | `followup` | `followup` keeps the v0.1 predictor; `mixed` adds grounded proactive candidates with F/P prefixes. |
| `maxRecentTurns` | 1 | Completed turns included in the transcript window (fold retains up to 4). |
| `maxTranscriptChars` | 6000 | Character budget for the retained transcript pairs. |
| `maxInputBytes` | 20000 | UTF-8 byte cap for the framed prompt before the call is refused. |
| `maxOutputTokens` | 512 | Output-token budget for the auxiliary call. |
| `timeoutMs` | 60000 | End-to-end deadline for the auxiliary call. |
| `maxSuggestionChars` | 240 | Per-candidate visible-character cap. |
| `provider` / `model` | unset | Optional route override; each member falls back to the session's latest logged route. |
| `acceptKey` | `Tab` | Shortcut that fills the selected candidate into the draft. |

Tool-activity summaries are included automatically (up to the 24 most recent calls in the retained window, names and outcomes only).

### Privacy and limits

- Each completed turn (or manual request) makes one bounded auxiliary call, using the configured route (session route by default) and consuming that model's tokens. If the model rejects the reasoning-off setting or returns reasoning-only output, up to two bounded retries can follow (at most three calls). If the route can't be resolved or the call fails, no suggestion is shown.
- Sent to the model: up to `maxRecentTurns` recent user/assistant pairs (redacted for common secret shapes) and the bounded tool name/outcome summary. Not sent: raw tool arguments or outputs, system prompts, reasoning traces, attachments bytes.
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

- `mode: followup`（默认）——提示词、解析、过滤和 UI 与 v0.1 完全一致；改回该值即可回退。
- `mode: mixed`——一次调用返回最多 `maxCandidates` 条带类型的候选：
  - `F:` **下一步追问**：v0.1 候选（短句、用户口吻、保守过滤）。
  - `P:` **主动改进**：基于对话或工具活动的具体工程下一步；可为 1–2 句并带理由，使用放宽的过滤规则。
- 候选新增可选 `kind: 'followup' | 'proactive'`（旧记录缺省按 `followup` 读取）；流式预览同样带类型。
- 当候选列表包含主动改进时，输入框工具栏显示类型标签 **Next step** / **Improvement**（中文 **下一步** / **改进建议**）；采纳仍只填入可编辑草稿。
- 插件卡片（及 `cordis.patch.yml`）提供 **建议模式 / Suggestion mode** 在「仅下一步」与「混合」之间切换。

设计说明与限制：[docs/v0.2-mixed-mode.md](docs/v0.2-mixed-mode.md)。

### 安装

本地 checkout（linked bundle，已通过 DSH 插件管理器在 Desktop profile 验证激活）：

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-nextup
```

或在 DSH Desktop 的 **插件 → 添加插件** 中指向该包。安装或重新构建客户端后请刷新页面或重启应用以加载新的 `lib/client.js`；通过卡片修改的宿主配置在下一个完成轮次生效。

### 使用

1. 完成普通对话轮次，并在智能体空闲、草稿为空时等待幽灵建议出现。
2. **Tab**（或采纳按钮）把当前候选填入草稿，发送前可继续编辑；**Alt+↑/↓** 切换候选。
3. 生成期间幽灵区显示流式预览；完成前 Tab 不会采纳。
4. 输入框工具栏按钮可在无建议且草稿为空时手动生成。
5. 候选数、模型路由、采纳快捷键位于 **插件页** 的 **NextUp 下一步建议**（同时注册为 `settings.section`）。

### 隐私与限制

- 每个完成轮次（或手动请求）发起一次有界辅助模型调用，默认跟随会话路由并消耗该模型 token；若模型不支持关闭推理或只返回推理内容，最多再进行两次有界重试（总计最多三次调用）。路由解析失败或调用失败时不显示建议。
- 发送给模型：最近至多 `maxRecentTurns` 轮的 user/assistant 文本（按常见密钥形态脱敏）+ 有界的工具名/结果状态摘要。不发送：工具原始参数/输出、系统提示词、推理过程、附件字节。
- **零会话日志写入**；建议保存在插件自己的数据域 `<dshHome>/storages/nextup/sessions/`，浏览器经插件自有路由 `/api/nextup` 读取。
- 流式采用宿主侧预览缓冲的渐进轮询，不是浏览器 SSE。
- v0.1 暂无回复下方候选 chips（仅输入框幽灵 + 工具栏切换）；仅 Web GUI / Desktop Web 面，无 TUI。
- MIT 许可，保留上游版权与许可声明（见 `LICENSE`）。

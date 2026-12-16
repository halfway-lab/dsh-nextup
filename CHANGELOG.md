# Changelog

## Unreleased — v0.6 evaluation pilot

- Added `scripts/eval-highest-leverage.mjs`: six fixed project-realistic scenarios; treatment is the v0.5 mixed highest-leverage prompt plus task context (top proactive candidate by `rankCandidates`), baseline is the v0.1 follow-up prompt without goal context; a blind local Ollama judge scores both in reversed order.
- First pilot (6 valid): NextUp 6 wins / 0 losses / 0 ties; mean judging score 8.58 vs 3.75; mean 2.08 s vs 0.40 s latency; mean prompt tokens 1,179.5 vs 472.2; mean top-candidate length 171.7 vs 17.7 chars. Explicit caveats: n=6 scenarios constructed by us, same model as judge, unequal detail/length, one weak baseline, judge proxy not real feedback. See `docs/v0.6-evaluation-pilot.md` and `docs/evals/highest-leverage-pilot.json`.
- Next step: real feedback capture (accept/dismiss/worth-it, keyed to session/turn/baseSeq/candidate/leverage) then an independent judge, length-controlled baseline and ~30 scenarios.
- Added the real-user feedback path: POST /api/nextup/feedback with accepted/dismissed/worth_it/not_worth_it signals; the host checks the suggestion identity, resolves the candidate by leverage-ranked display index and stores canonical text/kind/category/leverage in an additive feedback table keyed by a per-record-safe hash. Advisor gets worth-it buttons plus implicit accept/dismiss signals; the ghost and toolbar report accepted feedback without blocking. No session-log write.
- Added `scripts/summarize-nextup-feedback.mjs`: validates storage envelopes/bare rows with the feedback zod schema and aggregates rows, suggestion groups, signals, explicit worth-it rate, dismissed groups, accepted candidate indexes and leverage buckets. No acceptance-rate claim (missing exposure denominator); reads DSH_HOME or ~/.dsh/storages/nextup/feedback.
- Independent judge follow-up: a DeepSeek-V4.1-Flash subagent blind-judged the same six pairs in two separate passes with all A/B labels reversed between passes. Both passes chose NextUp 6/6 (means 9.00 vs 4.17 and 8.83 vs 4.17; combined 12/12, order-consistent). Added `scripts/eval-independent-judge.mjs` plus JSON verdicts/prompts under docs/evals/. Length-confounding and n=6 still unresolved.
- Equal-detail baseline follow-up: expanded scenarios to 30 (26 normal + 4 fallback controls), added `scripts/eval-legacy-comparison.mjs` and a snapshot of the v0.4 coverage-review prompt. With the same task context and detail requirement: 23 valid -> 7 NextUp wins / 4 losses / 12 ties, mean 7.39 vs 6.93; 4/4 fallback controls correct; 3/26 invalid. This qualifies the earlier 6-0 result and sets the next prompt hypothesis (prefer verifiable outcome over pure preparation steps). See `docs/v0.6-legacy-baseline.md`.
- Feedback-driven prompt iteration: mixed zh/en prompts now prefer the smallest complete action that produces a verifiable result or changes the system over pure inventory/list/definition steps, and combine cheap measurement/verification with the milestone action. No parser/scoring/persistence changes. On the same paired 30-scenario comparison: 24 valid -> 15 wins / 0 losses / 9 ties, mean 7.65 vs 5.77, candidate lengths 187.5 vs 186.6, 4/4 fallback controls. Same-set overfit risk remains; needs a fresh holdout and independent judge. See `docs/v0.6-prompt-iteration.md`.
- Tests: 19 test files / 345 tests pass (20 added: feedback path, roll-up, and prompt-contract coverage).

## v0.5.0 (2026-12-15, highest-leverage next step)

- Mixed mode is now an investment-ranking task instead of a coverage review: the model must silently compare at least three candidate actions, rank by expected value (goal/milestone progress, unblocking, risk/rework, user outcome, effort), and output only the highest-leverage tier. The "must include at least one A line" quota is gone; if no high-leverage next step exists, the advisor returns the unscored no-high-value-direction note (or another scored high-value direction).
- The first A line is explicitly the top-1 highest-leverage next step. It must say why this is the most worthwhile investment now and include a verifiable completion criterion. It defaults to one top pick; extra A lines are allowed only for genuinely comparable high-leverage alternatives.
- Every A line now includes an explicit 0-100 leverage score in its prefix (`A[category][L90]: ...`). The parser carries it as optional `leverage` through preview, durable records and browser validation. The advice strip sorts proactive candidates by leverage (not array position) and marks the highest-scoring one; a missing score yields no badge.
- When no candidate clears the highest-leverage bar, the advisor no longer stays silent or pads with low-value tests: it either proposes another high-value direction/content as a normally scored A, or emits one unscored `A[general]:` note saying that no high-value investment direction is available and a low-priority edge-case robustness batch may be done. This fallback is not awarded a top-pick badge.
- Ghost, toolbar controls and the advisor strip now share the leverage ranking before `useCandidateSelection`: default index 0 is the top-scored candidate. All-unscored lists keep original order with no badge. The direction fallback is a non-button advisor note excluded from the selectable candidate list (and from the ghost): with only a fallback there is no ghost or candidate navigation, and the toolbar offers “生成建议” instead of “采纳”.
- Edge-case robustness tests, naming/formatting and small refactors are explicitly low-leverage by default and are omitted unless they directly block the current milestone or are a required acceptance step.
- Task-context first-candidate and completion-criterion requirements remain authoritative.
- Tests: 18 test files / 325 tests pass (synced by verify:test-counts). Design notes: `docs/v0.5-high-leverage-next-step.md`.

## v0.4.0 (2026-12-15, session-aware advisor batch 1)

- Fold `goal/change`, `plan/mode` and `todo/write` into bounded, redacted transcript context (goal/plan flag/todos); mixed-mode framing and prompt include `[Goal]`, `[Plan Mode]` and `[Todo List]`, while followup mode remains unchanged. Transcript state version 4.
- Advisor strip adds a localized Dismiss button scoped to `sessionId` + `baseSeq`; dismissal clears on null suggestion, baseSeq rollback/change and session changes, and does not fill or send the draft.
- Added optional goal-driven `taskContext` for NextUp generation: the next-step board can send title, goal, current milestone, acceptance criteria, unfinished subtasks/todos, todo counts and numeric progress. Mixed prompts get `[Task Context]` and must lead with a next action toward the current milestone plus a completion criterion; the context is normalized, redacted, bounded and reused by automatic generation.
- Added `pnpm verify:secrets` credential scanner wired into `pnpm check` and CI; it scans working-tree files, the staged diff and recent commit diffs. `SECRETS_HISTORY_DEPTH` defaults to 5 and 0 scans all history (CI uses 0 with full fetch depth). `--root`/`SECRETS_SCAN_ROOTS` add scan roots (non-git roots use a filesystem scan); the workspace-level `verify-secrets.mjs` wrapper covers both `dsh-nextup` and the sibling `dsh-nextup-kanban-bridge`, and the bridge has its own `verify:secrets` gate plus an independent CI job. Test fixtures assemble fake secrets at runtime; an exact allowlist covers fake fixtures already present in old commits.
- Tests: 18 test files / 315 tests pass (synced by verify:test-counts). Design notes: `docs/v0.4-advisor-context.md`. Remaining v0.4 batches: grounding/dedupe, diff/project instructions, chips/feedback, live e2e/budgets.

## v0.3.0 (2026-12-15, advisor-led mixed mode)

- Default mode switched to advisor-led `mixed`: senior-advisor prompt with review dimensions (correctness, tests, performance, security, stability, content, UX, maintainability), categorized `A[category]:` candidates (1–3 sentences, action + evidence + verification), optional single `F:` follow-up, explicit "at least one A when improvement exists" guidance.
- New composer dock strip (`conversation.input.dock`) shows proactive suggestions with category labels; click fills the editable draft only. Hidden for follow-up-only results, non-empty drafts, running agents, or streaming previews.
- Mixed mode now includes bounded (300-char) secret-redacted tool input/result excerpts in `[Tool Activity]`; follow-up mode keeps names/outcomes/error codes only. Transcript state version 3; defaults raised (maxRecentTurns 2, maxTranscriptChars 10000, maxInputBytes 40000, maxOutputTokens 800, maxSuggestionChars 360).
- Rollback remains `mode: followup`; old records without kind/category remain readable. 16 test files / 294 tests pass; design notes in `docs/v0.3-advisor-mode.md`.
- `pnpm check` now runs `verify:test-counts`: Vitest JSON results are compared with the latest CHANGELOG entry and `AGENTS.md`, failing the check when documented counts drift.
- `verify:test-counts` parsing and count rewriting are unit-tested (multiple `AGENTS.md` mentions, missing or count-less latest CHANGELOG entry, skipped/todo Vitest reports); reports with skipped, todo, or failed tests fail the check rather than being counted as passing. `verify:test-counts --write` rewrites `AGENTS.md` and only the latest CHANGELOG release counts in place; all replacements are validated before writing, same-directory temporary backups are written before content changes, and originals are restored with rename if any write fails (including third-writeFile-call, backup-phase, and backup-cleanup failure tests asserting originals stay intact, every failure is reported, and a residual backup remains usable for recovery); `pnpm check` and CI run validation-only mode.
- Security hardening: parse-style credential redaction now masks token/secret/password/Authorization values in bash/JSON tool args/results (quoted/multiline values, JSON escapes, substitutions, continuations), with red/negative leak tests; unknown-name assignments are checked by a generic assignment pass so unclosed-quote detection does not depend on credential-key regexes. Unclosed quotes mark the redaction status and replace the entire text with a withheld placeholder (no partial/trailing result kept): `TOOL_DETAIL_WITHHELD` for tool input/output excerpts and `TEXT_WITHHELD` for retained user/assistant transcript text; well-formed blocks keep subsequent non-sensitive text visible (tested).
- Unclosed-quote fail-closed detection now covers both credential-named and unknown-name assignments, including escaped double quotes, single-quoted values, and multiline values containing `=`; `redactSecretsWithStatus().text` is asserted free of plaintext fragments, and callers replace the entire tool detail or retained transcript text with `TOOL_DETAIL_WITHHELD` / `TEXT_WITHHELD`.

## v0.2.0 (2026-12-15, mixed-mode prototype)

- Added opt-in `mode: mixed` with typed `F:` (follow-up) and `P:` (proactive) candidates, grounded proactive prompt, relaxed proactive filter, typed streaming previews, and toolbar kind labels (`下一步` / `改进建议`).
- Added the Suggestion mode setting; `mode: followup` remains the default and preserves v0.1 behavior for rollback. Old records without candidate `kind` remain readable.
- Design notes in `docs/v0.2-mixed-mode.md`.

## v0.1.0 (2026-12-15)

Forked from studyzy/dsh-suggest-prompt v1.4.0 (MIT). Highlights:

- Multi-candidate suggestions (1–5, default 3) stored as record version 2; candidate cycling with Alt+↑/↓ and toolbar prev/next + counter.
- Streaming preview: host-side candidate parsing from `ctx.llm.stream` text deltas, served via the read route and polled by the client while generating; acceptance deferred until the final record.
- Tool-activity context: fold retains tool call name/outcome/error code only; bounded summary included in prompt.
- Target DSH 0.3.0-rc.2 (engines, peer ranges, dev dependencies). Configurable `maxCandidates` in the plugin card.
- Added plugin display locales and icon; renamed package/bundle ids/routes/storage domain to NextUp.

Upstream history: see https://github.com/studyzy/dsh-suggest-prompt.

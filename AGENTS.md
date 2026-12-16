# AGENTS.md — dsh-nextup

NextUp is a fork of studyzy/dsh-suggest-prompt (MIT) targeting DSH 0.3.0-rc.2. It is a single-package bundle: host (./lib/index.js from src/*.ts) and browser half (./lib/client.js from src/browser/*). After installing locally, the host stores suggestions in its own storage domain (`nextup`) and the browser reads `/api/nextup` (POST, body `{sessionId}`) for `{ suggestion, preview }`; manual generation posts to `/api/nextup/generate`. Nothing is written to the session log.

## Commands

```sh
pnpm install --ignore-scripts
pnpm typecheck
pnpm test            # 323 unit tests (vitest)
pnpm verify:secrets  # scans working tree, staged diff and latest commits for credential literals
SECRETS_HISTORY_DEPTH=0 pnpm verify:secrets # scan all history (default: last 5 commits)
SECRETS_SCAN_ROOTS=../dsh-nextup-kanban-bridge pnpm verify:secrets # also scan a sibling workspace root
pnpm verify:test-counts # runs unit tests, then fails if CHANGELOG/AGENTS counts drift
pnpm verify:test-counts --write # rewrites AGENTS.md + latest CHANGELOG counts after test changes
pnpm build           # rm -rf lib, tsc -b + tsdown -> lib/index.js, lib/client.js
pnpm verify:client   # executes built client bundle against the platform module contract
pnpm check           # typecheck + verify:secrets + verify:test-counts + build + verify:client
```

## v0.1 architecture notes

- `src/index.ts`: host plugin (`name = 'nextup'`, `Config`, `inject = ['llm','sessions','storageDomain','connection']`). Registers `nextUpLifecycle` and `nextUpTranscript` projections, opens `nextupDomainSpec`, handles `turn/end` completed, serves read + manual generation routes via `ctx.connection.fetch.register`. Streaming preview is held on `SessionState.pending.preview` and returned by the read route while a generation is in flight.
- `src/transcript.ts`: pure fold for retained user/assistant text plus tool-activity rows (`tool/call`/`tool/result`: callId, name, status, errorCode only; no raw arguments/outputs; bounded at 64 rows retained / 24 in prompt).
- `src/generate.ts`: config validation (`maxCandidates` 1–5 default 3), prompts for multi-line candidates, `previewCandidates` / `finalCandidates` parsers, streaming `ctx.llm.stream` drain with onPreview callback, route fallback, reasoning-off with retry, deep-frozen options. Returns record `version: 2` with `suggestions: [{text,truncated}]`.
- `src/records.ts`: zod-validated v2 record schema; domain name `nextup`, `invalidRecords: 'backup-and-skip'`.
- `src/browser/`: `GhostSuggestion` (`conversation.input.overlay`, Tab accept, Alt+↑/↓ cycle, preview display), `SuggestionActions` (`conversation.input.right`, accept/generate, prev/next + `1/3` counter, preview disables acceptance), shared `candidate-selection.ts` store keyed by `sessionId:turn`, `suggestion-source.ts` poller (700ms idle / 300ms while previewing), `settings-controller.ts` + `SettingsCard.tsx` (provider/model/acceptKey/maxCandidates, staged saves via configForms).
- Versions: peer/dev dependencies pinned to 0.3.0-rc.2; `zod` must stay 4.6.6 to match the harness; keep handler packages in peerDependencies (never dependencies).
- `plugin_manager install_bundle` installed the local directory into the desktop profile as a linked bundle (`dsh-nextup` row active).
- Registration: the client registers the package-page config (`plugins.bundle.config`, keyed by `dsh-nextup`) and the 0.3 `settings.section` (id `nextup`), sharing one face; it deliberately does NOT register `plugins.item`, which is reserved for official settings pages.
- Tests: 18 files / 323 tests. E2E files under `tests/e2e` require a live model key and were not run here.
## v0.2 mixed-mode prototype

- `Config.mode` (`followup` default | `mixed`) is validated in `resolveNextUpConfig`, is a volatile field (schema uses `z.union([z.const('followup'), z.const('mixed')])`), and defaults to `followup` in `cordis.patch.yml` so v0.1 behavior rolls back by config.
- Candidate type `NextUpCandidate.kind?: 'followup' | 'proactive'` (optional for v0.1 records); preview suggestions are `{ text, kind }` objects. Mixed prompt asks for `F:` / `P:` line prefixes; `splitCandidateLine` strips them only in mixed mode. Follow-up filtering stays `shouldFilterSuggestion`; proactive uses `shouldFilterProactiveSuggestion`.
- Toolbar shows a localized kind badge (`下一步` / `改进建议`) only when at least one candidate is proactive; `GhostSuggestion` exposes `data-nextup-kind`. Settings card adds the suggestion-mode select. Design notes: `docs/v0.2-mixed-mode.md`.

## v0.3 advisor-led mixed mode

- Default mode is now `mixed` (bundle patch, Config schema, resolver fallback, settings projection); `followup` remains the explicit rollback to v0.1. Config/patch defaults raised: maxCandidates 3, maxRecentTurns 2, maxTranscriptChars 10000, maxInputBytes 40000, maxOutputTokens 800, maxSuggestionChars 360.
- `generate.ts` mixed prompt is a senior-advisor review across correctness/tests/performance/security/stability/content/ux/maintainability; prefixes: `A[category]:`, legacy `P[category]:`/`P:`, `F:` (optional follow-up). `NextUpAdvisoryCategory` lives in types; category is stored/previewed optionally and defaults to `general` for P lines/unknown tokens.
- `transcript.ts` keeps bounded (300-char) redacted `input`/`output` excerpts per tool row; state schema version 3. Only mixed mode includes those excerpts in `[Tool Activity]`; followup mode keeps v0.1 names/outcomes only.
- Browser half adds `AdvisorSuggestions` in `conversation.input.dock` (id `nextup-advisor`, locale `nextup.actions`) showing proactive candidates with category labels; click fills draft. Advisory category locale keys live in `action-locales.ts`.
- Tests: 18 files / 323 tests. Design doc: `docs/v0.3-advisor-mode.md`.

- `sanitize.ts` now redacts credential assignments with parse-style grouping (key + `[:=]`, then whole value: quoted/multiline values, JSON-escaped quotes, `$(...)` substitutions, backslash/line continuations, CLI flags, URL credentials, Authorization schemes). Secrets in tool inputs/outputs are replaced before clipping. Tests cover multiline export blocks with quoted values via `redactSecrets`, `fold`, `buildTranscript`, and the mixed-mode framed prompt. Unclosed credential quotes are reported by `redactSecretsWithStatus`; both `toolDetail` (tool input/output excerpts) and `retainedEntry` (user/assistant transcript text) withhold the whole text via shared helper `withholdOnUnclosedQuote(text, placeholder)` (no partial redaction retained): tool details use `TOOL_DETAIL_WITHHELD` and transcript text uses `TEXT_WITHHELD`, while well-formed export blocks keep following text such as `echo ready` visible. A transcript source-structure test (comments/strings stripped, function bodies matched) asserts `unclosedQuote` is referenced only inside the helper and both paths call it; a direct unit test covers closed (including truly multiline paired quote values such as `echo "a\nb"` and multiline `export` blocks) and unclosed helper inputs, explicitly asserting quote-internal newlines keep `unclosedQuote=false`, redacted output contains exported `SECRET_TOKEN_PLACEHOLDER` (raw value fragments absent), and a truly multiline input missing its closing quote returns `TEXT_WITHHELD`/`TOOL_DETAIL_WITHHELD` with `unclosedQuote=true`; a multiline unclosed `DB_PASSWORD` input with a distinct plaintext secret is asserted to return `TEXT_WITHHELD` without any pre-redaction secret or key fragments. Unknown-name assignments (`export X="...`, `MY_VALUE`, lowercase names) with unclosed multiline quotes are also detected by the generic assignment pass, report `unclosedQuote=true`, and return `TEXT_WITHHELD`; closed unknown-name assignments stay untouched. Quote-shape coverage includes escaped double quotes (`export X="a\"b\nc`), single-quoted values, and multiline values containing `=`; `redactSecretsWithStatus().text` is asserted free of plaintext fragments for all unclosed forms.

- `scripts/verify-test-counts.mjs` parsing is unit-tested in `tests/verify-test-counts.spec.ts` (multiple AGENTS mentions, missing or count-less latest CHANGELOG entry, malformed reports, Vitest reports with skipped/todo tests, and failure paths where one replacement cannot be applied, the second file write throws, the third writeFile call (first document write after two backups) throws, the second backup write throws, or backup cleanup also throws; those tests assert the files on disk still equal the originals, report both the backup-write and cleanup failures, and verify the leftover backup remains present and usable to restore the original content. The check fails on skipped/todo/failed reports).

## v0.4 session-aware advisor (batch 1)

- Transcript projection state version 4 adds bounded/redacted `context` (`goal`, `planActive`, `todos`) folded from `goal/change`, `plan/mode`, `todo/write`. Limits: goal 280 chars, 12 todos, 160 chars each; malformed events ignored; `goal/change` clear resets.
- Mixed-mode framing adds `[Goal]`, `[Plan Mode]`, `[Todo List]` sections and the mixed prompt tells the advisor to use them and avoid repeating completed work. Followup framing/prompt is unchanged.
- `AdvisorSuggestions` has a localized Dismiss button scoped to `sessionId` + `baseSeq`; dismissal clears on null suggestion, baseSeq change/rollback and session change, with no draft/send side effects.
- Tests cover context fold/clear/bounds/malformed events, mixed-vs-followup framing, prompt guidance and dismissal. Design notes: `docs/v0.4-advisor-context.md`.
- v0.4 goal-driven task context: `/api/nextup` and `/api/nextup/generate` accept optional `taskContext` (goal, current milestone, acceptance criteria, open subtasks, todo counts, numeric progress); values are sanitized/bounded and kept in memory per session. Mixed mode frames `[Task Context]` and requires the first candidate to advance the current milestone with a completion criterion; automatic generation uses the same stored context.
- `pnpm verify:secrets` scans tracked and untracked non-ignored text files, the staged diff and the added lines of recent commits for high-confidence token shapes and literal environment-secret assignments; `SECRETS_HISTORY_DEPTH` defaults to 5 and `0` scans all history (CI sets 0 and checks out full history). `--root <dir>` / `SECRETS_SCAN_ROOTS` add scan roots; non-git roots use a filesystem file scan. The workspace-root `verify-secrets.mjs` wrapper scans both `dsh-nextup` and the sibling `dsh-nextup-kanban-bridge`; that bridge also has its own `npm run verify:secrets` and a separate `credentials` CI job. Test fixtures assemble fake secrets at runtime; an exact commit/file/line/label allowlist covers the fake fixtures that remain in pre-refactor history.

## v0.5 highest-leverage next step

- v0.5 replaces the coverage-review mixed prompt with an investment-ranking contract: compare at least three candidate actions by expected value, keep only the highest-leverage tier, and make the first A candidate the top-1 next investment with expected impact and a verifiable completion criterion. The old "must include at least one A line" quota is removed; edge-case robustness tests / naming / small refactors are low-leverage by default, and with no high-leverage candidate the advisor returns the unscored no-high-value-direction note (or another scored high-value direction).
- Each A line carries an explicit 0-100 `[Lnn]` leverage score (e.g. `A[correctness][L95]: ...`), parsed as optional `leverage` and preserved through preview, records and browser validation. AdvisorSuggestions sorts proactive candidates by leverage descending instead of relying on array order; only a scored maximum gets `data-top-pick="true"` and the localized `advisorTopPick` badge (unscored legacy records get no badge). Task-context first-candidate and completion-criterion requirements remain authoritative.
- Tests cover the new prompt contract (no forced A line, highest-leverage/top-1 wording) and the top-pick badge. Design notes: `docs/v0.5-high-leverage-next-step.md`.
- Advisor ordering tests pin tie and partial-score boundaries: equal top scores keep original array order (earlier index wins the only badge); in partially scored lists, scored candidates sort before unscored ones by score while unscored candidates retain relative order.
- No-high-value fallback: when no candidate clears the highest-leverage bar, the prompt requires either another high-value direction/content (normally scored A) or one unscored `A[general]:` note saying no high-value direction is available and suggesting a low-priority edge-case robustness batch. It must not pad with low-value tests or split one low-value item into repeated work. The unscored note is shown without a top-pick badge.
- Shared ranking: `candidate-ranking.ts` is used by the ghost, toolbar and advisor strip before `useCandidateSelection`, so default index 0 is the highest-ranked candidate. All-unscored lists keep original order with no badge; the recognized direction-fallback note sorts after unscored real candidates and cannot become the default selection when a real unscored candidate exists.

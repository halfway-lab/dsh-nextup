# AGENTS.md — dsh-nextup

NextUp is a fork of studyzy/dsh-suggest-prompt (MIT) targeting DSH 0.3.0-rc.2. It is a single-package bundle: host (./lib/index.js from src/*.ts) and browser half (./lib/client.js from src/browser/*). After installing locally, the host stores suggestions in its own storage domain (`nextup`) and the browser reads `/api/nextup` (POST, body `{sessionId}`) for `{ suggestion, preview }`; manual generation posts to `/api/nextup/generate`. Nothing is written to the session log.

## Commands

```sh
pnpm install --ignore-scripts
pnpm typecheck
pnpm test            # 260 unit tests (vitest)
pnpm build           # rm -rf lib, tsc -b + tsdown -> lib/index.js, lib/client.js
pnpm verify:client   # executes built client bundle against the platform module contract
pnpm check           # typecheck + test + build + verify:client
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
- Tests: 14 files / 260 tests. E2E files under `tests/e2e` require a live model key and were not run here.
## v0.2 mixed-mode prototype

- `Config.mode` (`followup` default | `mixed`) is validated in `resolveNextUpConfig`, is a volatile field (schema uses `z.union([z.const('followup'), z.const('mixed')])`), and defaults to `followup` in `cordis.patch.yml` so v0.1 behavior rolls back by config.
- Candidate type `NextUpCandidate.kind?: 'followup' | 'proactive'` (optional for v0.1 records); preview suggestions are `{ text, kind }` objects. Mixed prompt asks for `F:` / `P:` line prefixes; `splitCandidateLine` strips them only in mixed mode. Follow-up filtering stays `shouldFilterSuggestion`; proactive uses `shouldFilterProactiveSuggestion`.
- Toolbar shows a localized kind badge (`下一步` / `改进建议`) only when at least one candidate is proactive; `GhostSuggestion` exposes `data-nextup-kind`. Settings card adds the suggestion-mode select. Design notes: `docs/v0.2-mixed-mode.md`.

# Changelog

## v0.1.0 (2026-12-15)

Forked from studyzy/dsh-suggest-prompt v1.4.0 (MIT). Highlights:

- Multi-candidate suggestions (1–5, default 3) stored as record version 2; candidate cycling with Alt+↑/↓ and toolbar prev/next + counter.
- Streaming preview: host-side candidate parsing from `ctx.llm.stream` text deltas, served via the read route and polled by the client while generating; acceptance deferred until the final record.
- Tool-activity context: fold retains tool call name/outcome/error code only; bounded summary included in prompt.
- Target DSH 0.3.0-rc.2 (engines, peer ranges, dev dependencies). Configurable `maxCandidates` in the plugin card.
- Added plugin display locales and icon; renamed package/bundle ids/routes/storage domain to NextUp.

Upstream history: see https://github.com/studyzy/dsh-suggest-prompt.

---
name: public-life-assistant-apis
version: "1.0.0"
license: MIT
description: "Integrates zero-key public APIs (weather, FX, NASA APOD, OpenAlex papers, dictionary, holidays, world clock), bilingual EN/AR reminders, and XSS-safe 512x512 SVG stickers with strict SSRF and privacy controls. Use when adding keyless daily-life tools to chat bots or agents."
requires:
  bins: ["node"]
  env: []
---

# Public Life-Assistant APIs

Keyless, SSRF-safe toolkit and chat-command blueprint extracted from `src/public-apis-toolkit.mjs`, `src/telegram-reminders.mjs`, and `src/telegram-stickers.mjs`.

## When to Use
- When adding daily-life bot commands (`/weather`, `/fx`, `/define`, `/paper`, `/holiday`, `/time`) without requiring paid API keys.
- When implementing bilingual English/Arabic natural reminders (`/remind`, `/reminders`) backed by SQLite / Durable Objects.
- When generating lightweight, deterministic `512x512` SVG stickers or badges from untrusted user text.

## Do NOT
- Do NOT fetch arbitrary user-supplied URLs; restrict outbound calls to an explicit HTTPS hostname allowlist (`PUBLIC_API_ALLOWED_HOSTS`).
- Do NOT follow HTTP `3xx` redirects blindly; always set `redirect: 'manual'` and fail closed.
- Do NOT parse unbounded JSON bodies or omit timeouts; enforce `AbortController` timeout and `readBoundedJsonBody`.
- Do NOT interpolate raw user text into SVG/HTML without strict XML escaping (`escapeXml`) and control-char stripping.
- Do NOT store guest reminders silently; require explicit command invocation and scope reads/deletes to `(user_id, chat_id)`.
- Do NOT execute network calls inside synchronous command routers or live third-party calls inside CI unit tests.

## Core Blueprint
1. **Keyless Public APIs (`src/public-apis-toolkit.mjs`):** Allowlisted hosts (`api.open-meteo.com`, `geocoding-api.open-meteo.com`, `api.frankfurter.app`, `api.nasa.gov`, `api.openalex.org`, `api.dictionaryapi.dev`, `date.nager.at`, `restcountries.com`), pure `Intl.DateTimeFormat` world clock, bilingual EN/AR formatters, and redacted errors.
2. **Bilingual Reminders (`src/telegram-reminders.mjs`):** Parse EN (`in 2h`, `tomorrow 09:00`) and AR (`بعد ساعتين`, `بكرة 09:00`) expressions. Lazily create schema only on explicit reminder commands and avoid idle `rowsWritten`.
3. **XSS-Safe SVG Stickers (`src/telegram-stickers.mjs`):** Deterministic theme hashing, Arabic RTL detection (`dir="rtl"`), strict XML escaping, zero `<script>` / event handlers / external refs, returning `{ filename, mime, content, width: 512, height: 512 }`.

## Explore -> Act -> Verify
1. **Explore:** Check existing allowlists, command-plane routes, privacy scoping, and dead-module inventories (`test/expand-0243-wave.test.mjs`).
2. **Act:** Add new keyless APIs via `safePublicApiFetch`, keep sync command routing pure, and wire imports cleanly into `src/telegram-command-plane.mjs`.
3. **Verify:** Run unit tests with mocked `fetchImpl`, test SSRF/redirect/XSS rejection, verify Arabic/English formatting, and confirm zero idle DB writes.

## Reference Anchors
- `src/public-apis-toolkit.mjs` — `PUBLIC_API_ALLOWED_HOSTS`, `safePublicApiFetch`, `parsePublicApiCommand`, `runPublicApiCommand`, `buildWorldClock`.
- `src/telegram-reminders.mjs` — `parseNaturalReminderExpression`, `createReminder`, `listReminders`, `deleteReminder`, `collectDueReminders`.
- `src/telegram-stickers.mjs` — `escapeXml`, `generateSvgSticker`, `parseStickerCommand`.
- `docs/FREE-PUBLIC-APIS-CATALOG.md` — curated zero-key APIs & MIT MCP catalog.

## Thinking / Cache
- Keep host allowlists, timeouts, and negative constraints static at the top of the prompt so dynamic query text never expands network or XSS trust boundaries.

# AI-Agent-Bridge — Public Launch Kit (EN + AR)

> Ready-to-publish launch copy for GitHub Discussions, Show HN, Reddit (`r/selfhosted`, `r/Cloudflare`), LinkedIn, and X.
> Zero secrets, zero personal emails, zero fabricated benchmarks.

- **Repository:** https://github.com/khaledwalid164-dev/AI-Agent-Bridge
- **Live Interactive Showcase:** https://khaledwalid164-dev.github.io/AI-Agent-Bridge/
- **GitHub Discussions:** https://github.com/khaledwalid164-dev/AI-Agent-Bridge/discussions
- **License:** MIT | **Target Budget:** `$0` Free Tiers

---

## 1. Why AI-Agent-Bridge Exists (Before vs After)

| Ordinary Single Bot / CLI | AI-Agent-Bridge (`v3.12.0`) |
|---|---|
| Dies when your laptop sleeps | **24/7 Cloudflare Edge continuity** — Telegram, reminders, public APIs, and `$0` cloud LLMs stay live with laptop closed |
| Loses work on webhook retries or network drops | **Idempotent SQLite DO queue + durable inbox + FIFO outbox** — zero duplicates, zero silent drops, ordered catch-up |
| Single vendor lock-in & high API bills | **Zero-cost multi-provider mesh** (Workers AI, Gemini, Groq, Cohere, Z.ai, keyless APIs) + optional local CLI boosts |
| Leaks profile/secrets across chats or prompts | **B25 guest-first privacy**, `/mydata export` + `/mydata delete`, 8/8 strict purpose-scoped tokens, `<untrusted_user_context>` isolation |
| Personal scripts nobody else can deploy | **60-second self-host (`npm run init`)**, **zero-key local demo (`node examples/demo.mjs`)**, **8 MIT skills**, **EN/AR interactive showcase** |

---

## 2. 60-Second Self-Host Flow

```sh
git clone https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git
cd AI-Agent-Bridge
node examples/demo.mjs        # 0 API keys, 0 network, runs real BridgeState DO in memory
npm run init -- --name my-ai-bridge   # generates clean gitignored wrangler.local.jsonc
npx wrangler deploy -c wrangler.local.jsonc
```

---

## 3. Show HN Copy

**Title:** `Show HN: AI-Agent-Bridge – $0 durable multi-agent bridge and Telegram assistant on Cloudflare Workers`

**Body:**
I built AI-Agent-Bridge (MIT) because I kept losing context when handing tasks between AI coding CLIs (Claude Code, Codex, DeepSeek harness, Goose) or when closing my laptop mid-task.

It runs a single idempotent control plane on Cloudflare Workers + SQLite Durable Objects (`$0` free tier):
- Monotonic `lease_generation` fencing so stale retries never overwrite newer completions
- Offline FIFO outbox with persistent `Retry-After` backoff and ordered catch-up
- 24/7 Telegram assistant that stays online with your laptop closed (`/demo`, `/remind`, `/fx`, `/weather`, `/paper`, `/sticker`, `/mydata`, EN/AR + opt-in personalization)
- 8 standalone MIT skills, zero-key local demo (`node examples/demo.mjs`), and a 60-second self-host CLI (`npm run init`)
- Hardened CI: `0` open CodeQL alerts, `0` secret-scanning alerts, `0` npm audit vulns, `0` exponential ReDoS, SHA-256 hash-locked CI deps, and mandatory `fast-check` + `Hypothesis` property tests.

Live interactive showcase: https://khaledwalid164-dev.github.io/AI-Agent-Bridge/
Repo: https://github.com/khaledwalid164-dev/AI-Agent-Bridge

---

## 4. Reddit Copy (`r/selfhosted` / `r/Cloudflare`)

**Title:** `Open-sourced a $0 durable multi-agent bridge + 24/7 Telegram assistant on Cloudflare Workers & SQLite DOs (MIT)`

Running a personal AI assistant on your laptop breaks the moment you close the lid. Running it on a VPS costs money and still needs retries/dedup/privacy controls.

AI-Agent-Bridge uses Cloudflare Workers Free + SQLite Durable Objects to give you:
- **60s zero-key demo:** `node examples/demo.mjs`
- **60s self-host:** `npm run init` -> `npx wrangler deploy -c wrangler.local.jsonc`
- **Laptop-off continuity:** Telegram commands, reminders, and `$0` cloud LLMs run on Edge; local CLIs join automatically when your machine is online
- **Privacy by default:** guest-first zero auto-save, `/mydata export`, `/mydata delete`, 8/8 strict scoped bearer tokens
- **Bilingual showcase (EN/AR):** https://khaledwalid164-dev.github.io/AI-Agent-Bridge/

Feedback and PRs welcome in Discussions: https://github.com/khaledwalid164-dev/AI-Agent-Bridge/discussions

---

## 5. LinkedIn / X Post (EN)

Built and open-sourced **AI-Agent-Bridge** (`MIT`, `$0` Cloudflare Workers + SQLite Durable Objects):
- Hand off tasks between Claude Code, Codex, DeepSeek `dsh`, Goose & Telegram
- Keep running 24/7 when your laptop is closed
- Zero duplicate jobs, ordered offline catch-up, strict scoped tokens, privacy-safe receipts
- Try in 60s with zero API keys: `node examples/demo.mjs`
- Interactive showcase: https://khaledwalid164-dev.github.io/AI-Agent-Bridge/
- Repo: https://github.com/khaledwalid164-dev/AI-Agent-Bridge

---

## 6. منشور الإطلاق بالعربية (LinkedIn / X / Discussions)

أطلقت مشروع **AI-Agent-Bridge** كمصدر مفتوح برخصة **MIT** ويعمل مجاناً **`$0`** على **Cloudflare Workers + SQLite Durable Objects**:

- يعمل **24/7 حتى مع إغلاق اللابتوب** (بوت تليجرام ذكي، تذكيرات موثوقة، أدوات حياة ومصادر بحث مجانية، وتخصيص اختياري يحفظ الخصوصية).
- ينسّق المهام بين وكلاء الذكاء الاصطناعي (`Claude Code`، `Codex`، `DeepSeek dsh`، `Goose`) مع منع التكرار والاستكمال بالترتيب بعد انقطاع الإنترنت.
- جاهز للتجربة بدون أي مفاتيح API خلال 60 ثانية: `node examples/demo.mjs`
- استضافة ذاتية خلال دقيقة واحدة: `npm run init`
- **العرض التفاعلي:** https://khaledwalid164-dev.github.io/AI-Agent-Bridge/
- **المستودع:** https://github.com/khaledwalid164-dev/AI-Agent-Bridge
- **المناقشات:** https://github.com/khaledwalid164-dev/AI-Agent-Bridge/discussions

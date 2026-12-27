# AI-Agent-Bridge — جسر الوكلاء الأذكياء

[![Version: v3.23.0](https://img.shields.io/badge/version-v3.23.0-00d4aa.svg)](CHANGELOG.md)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Budget: $0 Free-Tier](https://img.shields.io/badge/budget-%240%20free--tier-success.svg)](docs/SYSTEM-FLOWSHEET-AND-RULES.md)
[![Offline Demo: Zero Keys](https://img.shields.io/badge/demo-zero%20API%20keys-brightgreen.svg)](examples/demo.mjs)
[![Live Edge Dashboard](https://img.shields.io/badge/edge%20dashboard-%240%20live-0ea5e9.svg)](https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard)
[![English README](https://img.shields.io/badge/lang-English-1d4ed8.svg)](README.md)
[![Live Showcase](https://img.shields.io/badge/%D8%A7%D9%84%D8%B9%D8%B1%D8%B6%20%D8%A7%D9%84%D8%AA%D9%81%D8%A7%D8%B9%D9%84%D9%8A-EN%2FAR-7c3aed.svg)](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/)
[![Discussions](https://img.shields.io/badge/%D8%A7%D9%84%D9%85%D9%86%D8%A7%D9%82%D8%B4%D8%A7%D8%AA-Discussions-2563eb.svg)](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/discussions)

> **Hand off a task between AI tools. Go offline. Catch up in order.**
>
> **سلّم المهمة من أداة ذكاء اصطناعي إلى أخرى. اعمل دون اتصال. ثم استكمل بالترتيب.**

**ابدأ من هنا:**
- **لوحة تحكم الحافة الحية (`$0`):** [https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard](https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard)
- **العرض التفاعلي ومنصة الأدوات الحية (`$0` GitHub Pages):** [https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#workbench](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#workbench)
- **دراسة حالة Codeforces 2291 والتقييم الهندسي الصريح:** [docs/CODEFORCES-2291-CASE-STUDY.md](docs/CODEFORCES-2291-CASE-STUDY.md) · [`codeforces-2291-solver`](https://github.com/khaledwalid164-dev/codeforces-2291-solver)
- **أداة `bridge-rs` (Rust CLI):** [إصدارات GitHub](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/releases)
- **الاستضافة الذاتية في 60 ثانية:** `npm run init` ([docs/SELF-HOSTING.md](docs/SELF-HOSTING.md))
- **العرض المحلي بدون مفاتيح:** `node examples/demo.mjs`
- **حزمة الإضافات (Plugin SDK):** [docs/PLUGIN-SDK.md](docs/PLUGIN-SDK.md)

**الدليل الإنجليزي الكامل:** [README.md](README.md) · **المناقشات:** [GitHub Discussions](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/discussions) · **حزمة الإطلاق العام:** [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md) · **دليل التشخيص والحصص:** [docs/TROUBLESHOOTING-AND-QUOTA.md](docs/TROUBLESHOOTING-AND-QUOTA.md) · **الاستضافة الذاتية:** [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) · **سياسة الأمان:** [SECURITY.md](SECURITY.md)

> **الإصدار:** `v3.23.0` (`W32` — توحيد `BRIDGE_VERSION` وتحديث حزم Rust والمزامنة المحلية؛ وسابقاً `v3.21.1`، `v3.21.0` التي دمجت وسم `v3.20.0`، `v3.19.1`، `v3.19.0`، `v3.18.0`، `v3.15.0`، `v3.12.0`، و`v3.11.0`) على فرع `main` — يعمل **24/7 على Cloudflare Edge حتى مع إغلاق اللابتوب**، مع 6 أدوات متصفح مجانية مباشرة على GitHub Pages، وتوسيع واجهات `$0` العامة (`PubChem` و`arXiv` و`Hacker News` و`World Bank` و`Wikipedia EN/AR`)، ودراسة حالة `Codeforces 2291`، وقاعدة بيانات SQLite سحابية دائمة (`/profile` و`/remember`)، ونقاط اكتشاف ChatGPT الحية (`/llms.txt` و`/project-brief.json` و`bridge_project_brief`)، وحماية كاملة ضد تسرب سلاسل التفكير (`<think>` / CoT)، وأمر فحص `npm run verify-a2a`، ومستكشف أوامر تفاعلي على `/dashboard`، وحزمة إضافات `docs/PLUGIN-SDK.md`، وإعداد استضافة ذاتية في 60 ثانية عبر `npm run init`. راجع [docs/CLAIMS.md](docs/CLAIMS.md) و[CHANGELOG.md](CHANGELOG.md) وسجلّ التغييرات [docs/OWNER-CHANGE-LOG.md](docs/OWNER-CHANGE-LOG.md).

يمنح **AI-Agent-Bridge** الأفراد والفرق الصغيرة مستوى تحكّم واحدًا موثوقًا ومتكرّرًا بأمان (Idempotent) يربط بين أدوات البرمجة المحلية (`Antigravity`، `Codex`، `Claude Code`، `DeepSeek Harness` المعروف بـ `dsh`، `Goose`، `OpenCode`، `OpenBot`، و`Freefall` للقراءة فقط)، وبين حوسبة الحافة على **Cloudflare Workers** مع **SQLite Durable Objects** (`BridgeState` و`OAuthState`)، وبين قنوات المحادثة والتتبّع (`Telegram`، `Slack`، `Notion`، `Linear`، `GitHub`، والبريد الموقّع). يمنع النظام تنفيذ المهام مرتين، ويحجب المحاولات القديمة برموز تأجير تصاعدية، ويفرض سياسات المهام الآلية عبر `src/task-taxonomy.mjs`، ويحفظ نوايا التسليم لتنجو من الأعطال، ويعيد المزامنة بالترتيب بعد الانقطاع، مع استهداف التشغيل المجاني **`$0`** على الطبقات المجانية المؤهّلة.

**روابط سريعة:** [مخطط النظام والقواعد](docs/SYSTEM-FLOWSHEET-AND-RULES.md) · [دليل المهارات العامة](docs/PUBLIC-SKILLS-AND-SERVICES.md) · [واجهات API العامة المجانية](docs/FREE-PUBLIC-APIS-CATALOG.md) · [المساهمة](CONTRIBUTING.md) · [الأمان](SECURITY.md) · [مدونة السلوك](CODE_OF_CONDUCT.md)

---

## العرض المحلي في 60 ثانية بدون مفاتيح

يتطلب **Node.js 24+** فقط. يشغّل العرض فئة `BridgeState` الحقيقية فوق `node:sqlite` في الذاكرة مع تعطيل `fetch` الصادر — **بدون مفاتيح API، وبدون حساب Cloudflare، وبدون أي اتصال بالشبكة**:

```sh
node examples/demo.mjs
```

المخرجات المتوقعة:

```text
01   100 duplicate deliveries of one event -> 1 queued job, 99 deduplicated.
02   Completion from wrong lease_generation rejected (fenced=true).
03   Repeated valid completion -> 1 durable delivery intent (no external send attempted).
04   Ordered offline catch-up -> all 100 messages recovered in sequence.
PASS   Node.js + in-memory SQLite. Simulated execution. Zero API keys, zero network.
```

ثم شغّل الاختبارات وفحص الجهوزية:

```sh
npm test
npm run doctor
```

### استضافة ذاتية في 60 ثانية (`npm run init`)

أنشئ ملف `wrangler.local.jsonc` نظيفاً (متجاهَل في Git وبدون أي معرّفات شخصية أو أسرار) وانشر نسختك الخاصة على حساب Cloudflare المجاني لتعمل **24/7 حتى مع إغلاق اللابتوب**:

```sh
npm run init -- --name my-ai-agent-bridge
npx wrangler deploy -c wrangler.local.jsonc
```

---

## لمحة عن البنية المعمارية

المخططات الكاملة (تدفّق الطلب، وآلة حالات المهمة، وشبكة الوكلاء الثمانية ثنائية الاتجاه) في [docs/SYSTEM-FLOWSHEET-AND-RULES.md](docs/SYSTEM-FLOWSHEET-AND-RULES.md).

```mermaid
flowchart LR
  TG["Telegram (21 لغة)"] --> W["Cloudflare Worker"]
  SL["Slack / GitHub / Email"] --> W
  MCP["عملاء MCP عبر OAuth 2.1"] --> W
  W --> T["task-taxonomy + smart-task-router"]
  T --> BS[("BridgeState DO (SQLite)")]
  T --> AI["Workers AI / شبكة $0"]
  D["الوسيط المحلي"] <-->|مهام مؤجّرة بـ lease| W
  D --> CLI["Codex / Claude / DSH / Goose / OpenCode"]
```

- **تصنيف 17 فئة مهام** (`src/task-taxonomy.mjs`): طبقات `T0`–`T3` ومستويات الحساسية وموافقة B25 للضيوف والمدقّقات الإلزامية (`physics_2nd_law`، `medical_citation_guard`، `strict_verdict_v1`، `artifact_receipt`) والحظر الصارم (`muse` موقوف بقرار المالك، و`hex` مقفل مؤقتًا).
- **استقبال متكرر بأمان (Idempotent) وصندوق صادر دائم:** تتجمّع الأحداث وفق `idempotency_key`، وتُكتب نوايا `delivery_outbox` في نفس معاملة SQLite.
- **تأجير تصاعدي (Lease fencing):** كل استحواذ على مهمة يُصدر `lease_token` و`lease_generation` تصاعديًا، وأي إكمال قديم أو متعارض يُرفض بـ `409`.
- **استكمال مرتّب بعد الانقطاع:** مؤشرات `seq` تصاعدية مع ترقيم صفحات مقيّد بوحدات UTF-8.
- **رموز نطاق صارمة:** 8 رموز منفصلة (`SCOPED_TOKENS_STRICT=1`) بدل الأسرار المشتركة.

---

## 8 مهارات MIT قابلة لإعادة الاستخدام

كل مهارة في `skills/*/SKILL.md` بسيطة التنسيق وفق معيار agentskills.io / OpenClaw: ترويسة YAML قصيرة، وحدود صريحة لما هو ممنوع، وترخيص MIT، وجسم أقل من 150 سطرًا. الفهرس الكامل في [skills/README.md](skills/README.md).

| # | المهارة | ما تحلّه |
| :--- | :--- | :--- |
| 1 | [durable-bridge-orchestrator](skills/durable-bridge-orchestrator/SKILL.md) | استقبال Idempotent، حجب التأجير التصاعدي، صندوق صادر معاملاتي، استكمال مرتّب |
| 2 | [zero-cost-llm-mesh](skills/zero-cost-llm-mesh/SKILL.md) | تبديل متعدد المزوّدين بتكلفة `$0`، حرّاس التكلفة، إسناد النموذج بدقة |
| 3 | [cloudflare-do-quota-guard](skills/cloudflare-do-quota-guard/SKILL.md) | عدّادات SQLite بترتيب O(1)، تراجع واعٍ بالحصص، ترقيم صفحات مقيّد بالبايت |
| 4 | [chemeng-physics-verifier](skills/chemeng-physics-verifier/SKILL.md) | فحوص الكتلة والطاقة والأبعاد والقانون الثاني لمخرجات الهندسة الكيميائية |
| 5 | [safe-agent-sandbox](skills/safe-agent-sandbox/SKILL.md) | حماية SSRF وإعادة التوجيه، HMAC ثابت الزمن، إخفاء الأسرار، أحكام fail-closed |
| 6 | [public-life-assistant-apis](skills/public-life-assistant-apis/SKILL.md) | واجهات مجانية بلا مفاتيح (طقس، عملات، أوراق علمية، عطلات، وقت)، تذكيرات عربية/إنجليزية، ملصقات SVG |
| 7 | [offline-sync-outbox](skills/offline-sync-outbox/SKILL.md) | صندوق صادر FIFO دائم، هوية وجهة مثبّتة، تحقق صارم من ACK، حجر قبل التقدّم، تراجع `Retry-After` دائم، كشف فجوات الحدّ المُقلَّم |
| 8 | [telegram-reliable-bot](skills/telegram-reliable-bot/SKILL.md) | إيصالات `update_id` دون تخزين نص الرسائل، حالات تسليم `ambiguous`، جدولة عادلة بالدوران بين `chat_id`، حذف B25 للضيوف |

---

## مركز تحكّم Telegram والمساعد الخارق بـ 21 لغة

يعمل **24/7 على Cloudflare Edge حتى مع إغلاق اللابتوب** (`Muse: paused_by_owner`).

### جدول أوامر بوت تيليجرام الخارق (Telegram Super-Bot Commands)

| الأمر | البدائل | الوظيفة (24/7 على السحابة) |
| :--- | :--- | :--- |
| `/council` | — | تركيب جماعي واستشارة متعددة النماذج عبر مزوّدي `$0` |
| `/deep` | — | بحث وتحليل سحابي عميق متعدد الخطوات |
| `/image` | `/draw`, `/img` | توليد صور مجاني عبر Gemini / Flux داخل المحادثة |
| `/voice` | `/tts`, `/say` | رد صوتي طبيعي باللهجة/اللغة المكتشفة |
| `/file` | `/doc` | إنشاء وإرسال ملفات ومستندات مباشرة من الحافة |
| `/profile` | — | عرض وإدارة ملفك الشخصي المحفوظ في SQLite السحابية 24/7 |
| `/remember` | — | حفظ تفضيلاتك وحقائقك في قاعدة بيانات SQLite السحابية 24/7 |
| `/agents` | — | عرض حالة الوكلاء المتصلين وتوفّرهم |
| `/remind` | `/reminders` | تذكيرات عربية/إنجليزية في DO SQLite مع مراجعة الغموض |
| `/fx` | — | تحويل العملات لحظيًا بدون مفاتيح API |
| `/weather` | — | حالة الطقس المباشرة بدون مفاتيح API |
| `/paper` | — | تلخيص والبحث عن الأوراق العلمية (OpenAlex / arXiv) |

- **21 لغة وخطًا كتابيًا** (`src/telegram-language.mjs`): كشف محلي بلا شبكة يراعي الخصوصية (B25) للعربية بلهجاتها المصرية والخليجية، والإنجليزية، والفرنسية، والإسبانية، والألمانية، والإيطالية، والبرتغالية، والروسية، والصينية، واليابانية، والكورية، والتركية، والهندية، والأردية، والفارسية، والعبرية، واليونانية، والتايلاندية، والإندونيسية، والهولندية، والبولندية.
- **أوامر يومية مجانية بلا مفاتيح** (`src/public-apis-toolkit.mjs`): `/weather` و`/fx` و`/define` و`/paper` و`/holiday` و`/nasa` و`/country` و`/chem` و`/arxiv` و`/hn` و`/wiki` و`/time` عبر قائمة مضيفين مسموحة HTTPS فقط.
- **مركز تحكّم موجّه:** `/demo` يعرض جولة آمنة داخل المحادثة، و`/help` يشرح الأوامر بلغة المستخدم.
- **تذكيرات عربية/إنجليزية بنطاق محدود:** `/remind` و`/reminders` و`/remind delete <id>` تُحفظ في SQLite الخاصة بـ DO. عند وجود غموض في الوقت أو المنطقة الزمنية أو صيغة تاريخ ماضية أو غير واضحة، يعرض البوت **مراجعة الغموض (ambiguous review)** بدل التخمين الصامت. ويمسح `/mydata delete` التذكيرات المؤكّدة.
- **ملصقات SVG حتمية آمنة:** `/sticker` يولّد ملصقًا `512x512` مع تهريب XML صارم ضد XSS.
- **خصوصية الضيوف أولًا (B25):** الجلسات مؤقتة افتراضيًا، مع `/memory on` و`/memory off` و`/mydata export` و`/mydata delete` التي تشمل الجداول الـ 15 المرتبطة بالمستخدم. لا يُحفظ أي تذكير للضيف دون أمر صريح.

---

## مصفوفة التوافق (Compatibility Matrix)

| السطح | المدعوم / المستهدف | ملاحظات |
| :--- | :--- | :--- |
| بيئة التشغيل | **Node.js 24+** | وحدات ESM و`node:sqlite` و`node --test` المدمجة |
| بيئة MCP العلمية | **Python 3.12+** | عرض CoolProp / ChemEng MCP داخل `plugins/chemeng-core-mcp` (اختياري) |
| نظام التشغيل | **Windows 11** و**Linux** و**macOS** | الوسيط المحلي والموجّهات والسكربتات؛ أدوات PowerShell اختيارية |
| الحوسبة السحابية | **Cloudflare Workers Free** + SQLite Durable Objects | بلا إضافات مدفوعة، بلا KV، والسجلات والتتبّع معطّلة افتراضيًا |
| البروتوكولات | **MCP** (OAuth 2.1) و**A2A v1.0** | رموز نطاق منفصلة؛ MCP المخصّص في ChatGPT مشروط بمساحة العمل |
| المحادثة | Telegram (21 لغة)، Slack، Notion، Linear، GitHub | خطّاف Notion موقوف مؤقتًا على نسخة المشرف؛ يمكن للمستضيف الذاتي ضبط أسراره |
| الميزانية | **`$0` Free Tier** | مزوّدون مجانيون فقط؛ دقائق GitHub Actions محدودة؛ التدهور الآمن موثّق أدناه |

---

## الخصوصية والاحتفاظ والحذف وسلامة التدهور (`$0`)

- **العرض المحلي:** `node examples/demo.mjs` لا يجري أي طلب شبكة ولا يكتب على القرص ولا يرسل شيئًا خارج جهازك.
- **العامل المستضاف ذاتيًا:** الحالة ومعرّفات التكرار وبيانات التأجير ونوايا التسليم وآخر 1,000 صف تدقيق تبقى في **SQLite Durable Objects الخاصة بك**. التتبّع وسجلات الاستدعاء معطّلة افتراضيًا (`traces.enabled: false` و`invocation_logs: false`).
- **الاحتفاظ والحذف (GDPR / B25):** سجلّ التدقيق محدود النطاق؛ `/mydata export` يصدّر بيانات المستخدم، و`/mydata delete` يمسح بياناته من الجداول الـ 15، مع خطوات تشغيلية لحذف العامل ومسح مساحة العمل المحلية وإلغاء الرموز وخطّافات الويب. راجع [SECURITY.md](SECURITY.md).
- **المزوّدون الخارجيون:** لا يغادر النصّ العاملَ إلا إلى قناة أو مزوّد مجاني فعّلته صراحةً. رموز النطاق المنفصلة تحلّ محلّ الأسرار المشتركة.
- **سلّم التدهور الآمن:** عند تضييق حصص `$0` يتدهور النظام بالترتيب: خدمة من الذاكرة المؤقتة (cache) ثم تخطّي التوصيات الخلفية ثم تأجيل التنبيهات غير الحرجة ثم الرد بـ `503 Retry-After` لتخفيف الحمل. لا تُفرض تكاليف مدفوعة بصمت.

### حدود الحصة المجانية (`$0`)

المرجع الرسمي لطبقة Cloudflare Workers Free / SQLite Durable Objects: **5M `rowsRead` يوميًا** و**100k `rowsWritten` يوميًا** (أي 5,000,000 قراءة و100,000 كتابة). تقديرات السعة التلقائية:

| المستخدمون | القراءات/اليوم (تقديري) | الكتابات/اليوم (تقديري) | الحالة |
| :--- | :--- | :--- | :--- |
| 10 | أقل من 1M | أقل من 20k | مساحة كبيرة ضمن `$0` |
| 100 | ~1M–2M | ~20k–50k | آمن مع التخزين المؤقت |
| 1,000 | يقترب من 5M | ~50k–100k | يحتاج ترشيدًا وتدهورًا آمنًا |
| 10,000 | يتجاوز 5M | يتجاوز 100k | استضافة ذاتية/عاملات منفصلة أو ترقية مدفوعة |

الافتراضات والتفاصيل الكاملة وخطة التوسّع في [docs/TROUBLESHOOTING-AND-QUOTA.md](docs/TROUBLESHOOTING-AND-QUOTA.md). لا تستخدم نقطة نهاية المشرف لمهامك الخاصة؛ انشر عاملًا معزولًا وفق [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

---

## الاستضافة الذاتية والتشغيل

1. انسخ [`wrangler.selfhost.example.jsonc`](wrangler.selfhost.example.jsonc) إلى `wrangler.local.jsonc` (غير متتبّع في Git) واستبدل المعرّفات.
2. راجع [`.env.example`](.env.example) للمتغيّرات المطلوبة والاختيارية (أسماء الأسرار فقط).
3. اتبع [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) و[دليل التشخيص والحصص](docs/TROUBLESHOOTING-AND-QUOTA.md).
4. على Windows 11:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-windows.ps1
npm test
npx wrangler deploy --dry-run --config wrangler.local.jsonc
```

## الترخيص

MIT — راجع [LICENSE](LICENSE). أي اعتماديات مدمجة يجب أن تبقى ضمن `MIT` أو `Apache-2.0` أو `BSD` أو `ISC` (دون دمج GPL/AGPL).

## روابط ذات صلة

- [English README](README.md) · [التشخيص والحصص](docs/TROUBLESHOOTING-AND-QUOTA.md) · [الاستضافة الذاتية](docs/SELF-HOSTING.md)
- [سياسة الأمان](SECURITY.md) · [المساهمة](CONTRIBUTING.md) · [مدونة السلوك](CODE_OF_CONDUCT.md) · [المهارات](skills/README.md)
- [مخطط النظام والقواعد](docs/SYSTEM-FLOWSHEET-AND-RULES.md) · [الادّعاءات الموثّقة](docs/CLAIMS.md) · [سجل التغييرات](CHANGELOG.md)

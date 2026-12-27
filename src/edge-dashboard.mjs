import { BRIDGE_VERSION } from './project-brief.mjs';

function generateCspNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function buildEdgeDashboardCsp(nonce) {
  const safeNonce = String(nonce || '').replace(/[^A-Za-z0-9_-]/g, '');
  const src = safeNonce ? `'nonce-${safeNonce}'` : "'none'";
  return `default-src 'none'; script-src ${src}; style-src ${src}; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
}

export const EDGE_DASHBOARD_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

const REPO_URL = 'https://github.com/khaledwalid164-dev/AI-Agent-Bridge';
const PAGES_URL = 'https://khaledwalid164-dev.github.io/AI-Agent-Bridge/';
const CP_CHALLENGES_URL = 'https://github.com/khaledwalid164-dev/codeforces-2291-solver';

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getPublicVersion(env) {
  const rawId = env?.CF_VERSION_METADATA?.id;
  if (typeof rawId !== 'string') return 'dev';
  const trimmed = rawId.trim();
  if (!trimmed) return 'dev';
  return trimmed.slice(0, 48);
}

function buildCapabilityFlags(env) {
  return [
    { key: 'gemini', labelEn: 'Gemini 3.x Routing', labelAr: 'توجيه Gemini 3.x', active: Boolean(env?.GEMINI_API_KEY || env?.GOOGLE_API_KEY) },
    { key: 'workers_ai', labelEn: 'Workers AI ($0)', labelAr: 'Workers AI ($0)', active: Boolean(env?.AI) },
    { key: 'media_gen', labelEn: 'Media & TTS Gen', labelAr: 'توليد الصور والصوت', active: Boolean(env?.GEMINI_API_KEY || env?.POLLINATIONS_API_KEY || env?.HF_TOKEN || env?.AI) },
    { key: 'superpower', labelEn: 'Telegram Superpower', labelAr: 'مساعد تيليجرام', active: true },
    { key: 'plugin_sdk', labelEn: 'Plugin SDK v1.0', labelAr: 'حزمة الإضافات v1.0', active: true },
  ];
}

function renderDashboardHtml(env, cspNonce = '') {
  const version = escapeHtml(getPublicVersion(env));
  const safeNonce = escapeHtml(cspNonce);
  const capabilities = buildCapabilityFlags(env);
  const activeFlagsCount = capabilities.filter(c => c.active).length;
  const museStatus = env?.MUSE_ENABLED === '1'
    ? { en: 'Enabled', ar: 'مفعّل', ok: true }
    : { en: 'Paused by owner', ar: 'متوقف من المالك', ok: false };

  const capabilityPillsHtml = capabilities
    .map(cap => {
      const stateClass = cap.active ? 'pill-on' : 'pill-standby';
      const stateText = cap.active ? 'READY' : 'STANDBY';
      return `<div class="cap-pill ${stateClass}" data-cap="${escapeHtml(cap.key)}">
        <span class="cap-dot"></span>
        <span class="cap-name" data-en="${escapeHtml(cap.labelEn)}" data-ar="${escapeHtml(cap.labelAr)}">${escapeHtml(cap.labelEn)}</span>
        <span class="cap-state">${stateText}</span>
      </div>`;
    })
    .join('\n          ');

  const museClass = museStatus.ok ? 'pill-on' : 'pill-paused';

  return `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AI Agent Bridge — $0 Live Edge Dashboard</title>
  <style nonce="${safeNonce}">
    :root {
      --bg: #08090d;
      --surface: #11131b;
      --surface-2: #171a25;
      --fg: #edf0f7;
      --muted: #8b92a8;
      --accent: #00d4aa;
      --accent-soft: rgba(0, 212, 170, 0.14);
      --warn: #f5b942;
      --warn-soft: rgba(245, 185, 66, 0.14);
      --border: #252a3b;
      --radius: 12px;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: radial-gradient(circle at 15% 10%, rgba(0, 212, 170, 0.08), transparent 45%), var(--bg);
      color: var(--fg);
      line-height: 1.55;
      min-height: 100vh;
    }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .container { max-width: 1040px; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; }
    header.topbar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 1rem;
      padding-bottom: 1.25rem;
      border-bottom: 1px solid var(--border);
      margin-bottom: 1.75rem;
    }
    .brand { display: flex; flex-direction: column; gap: 0.25rem; }
    .brand h1 { margin: 0; font-size: 1.45rem; letter-spacing: -0.02em; }
    .brand-sub { color: var(--muted); font-size: 0.9rem; }
    .controls { display: flex; align-items: center; gap: 0.65rem; flex-wrap: wrap; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 0.35rem 0.75rem;
      font-size: 0.8rem;
      color: var(--muted);
    }
    .badge strong { color: var(--accent); font-family: ui-monospace, Menlo, Consolas, monospace; }
    .lang-switch {
      display: inline-flex;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 0.2rem;
    }
    .lang-btn {
      border: none;
      background: transparent;
      color: var(--muted);
      padding: 0.3rem 0.75rem;
      border-radius: 999px;
      cursor: pointer;
      font-weight: 600;
      font-size: 0.8rem;
    }
    .lang-btn.active { background: var(--accent); color: #051410; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 1rem;
      margin-bottom: 1.5rem;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1.15rem;
    }
    .card-spaced {
      margin-bottom: 1.5rem;
    }
    .shield-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 0.65rem;
    }
    .shield-item {
      padding: 0.55rem 0.75rem;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.15rem;
    }
    .shield-val {
      font-family: ui-monospace, Menlo, Consolas, monospace;
      font-size: 0.85rem;
      font-weight: 700;
      color: var(--accent);
    }
    .shield-label {
      font-size: 0.75rem;
      color: var(--muted);
    }
    .card h2 {
      margin: 0 0 0.65rem;
      font-size: 1rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .status-line {
      font-family: ui-monospace, Menlo, Consolas, monospace;
      font-size: 0.85rem;
      color: var(--accent);
      margin-bottom: 0.45rem;
    }
    .status-meta { color: var(--muted); font-size: 0.82rem; word-break: break-word; }
    .caps-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 0.65rem;
    }
    .cap-pill {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.55rem 0.75rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 0.82rem;
    }
    .cap-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
    .pill-on .cap-dot { background: var(--accent); }
    .pill-on .cap-state { color: var(--accent); font-weight: 600; font-size: 0.72rem; }
    .pill-standby .cap-state { color: var(--muted); font-size: 0.72rem; }
    .pill-paused { border-color: rgba(245, 185, 66, 0.35); background: var(--warn-soft); }
    .pill-paused .cap-dot { background: var(--warn); }
    .pill-paused .cap-state { color: var(--warn); font-weight: 600; font-size: 0.72rem; }
    pre.code {
      margin: 0.65rem 0 0;
      padding: 0.85rem;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      font-family: ui-monospace, Menlo, Consolas, monospace;
      font-size: 0.8rem;
      overflow-x: auto;
      color: #d7e4ff;
    }
    .links-row { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-top: 0.6rem; }
    .link-chip {
      display: inline-flex;
      align-items: center;
      padding: 0.4rem 0.7rem;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-size: 0.8rem;
      font-family: ui-monospace, Menlo, Consolas, monospace;
    }
    .footer-note {
      margin-top: 1.5rem;
      padding-top: 1rem;
      border-top: 1px solid var(--border);
      color: var(--muted);
      font-size: 0.8rem;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.75rem;
    }
    .arch-pills {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 0.75rem;
      margin-bottom: 1.5rem;
    }
    .arch-pill {
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
      padding: 0.8rem 0.95rem;
      border-radius: var(--radius);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .arch-pill-title {
      font-weight: 700;
      font-size: 0.88rem;
      color: var(--accent);
    }
    .arch-pill-sub {
      font-size: 0.78rem;
      color: var(--muted);
    }
    .explorer-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 1rem;
    }
    .cmd-list, .curl-list {
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
      margin-top: 0.5rem;
    }
    .cmd-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      padding: 0.5rem 0.7rem;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .cmd-info {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .cmd-code {
      font-family: ui-monospace, Menlo, Consolas, monospace;
      font-size: 0.82rem;
      color: var(--accent);
      word-break: break-word;
    }
    .cmd-desc {
      font-size: 0.76rem;
      color: var(--muted);
    }
    .copy-btn {
      flex-shrink: 0;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      border-radius: 6px;
      padding: 0.28rem 0.6rem;
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
    }
    .copy-btn:hover {
      border-color: var(--accent);
      color: var(--accent);
    }
    .copy-btn.copied {
      background: var(--accent);
      border-color: var(--accent);
      color: #051410;
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand">
        <h1 data-en="AI Agent Bridge — $0 Live Edge Dashboard" data-ar="جسر وكلاء الذكاء الاصطناعي — لوحة التحكم السحابية ($0)">AI Agent Bridge — $0 Live Edge Dashboard</h1>
        <div class="brand-sub" data-en="Read-only Cloudflare Edge status, capability flags &amp; zero-cost developer quickstart" data-ar="حالة حافة Cloudflare للقراءة فقط، مؤشرات القدرات، وبداية سريعة مجانية للمطورين">Read-only Cloudflare Edge status, capability flags &amp; zero-cost developer quickstart</div>
      </div>
      <div class="controls">
        <span class="badge">Build <strong>${version}</strong></span>
        <span class="badge">Tier <strong>$0</strong></span>
        <div class="lang-switch" role="group" aria-label="Language">
          <button type="button" class="lang-btn active" data-lang="en">EN</button>
          <button type="button" class="lang-btn" data-lang="ar">AR</button>
        </div>
      </div>
    </header>

    <section class="arch-pills" aria-label="Architecture Highlights">
      <div class="arch-pill">
        <span class="arch-pill-title" data-en="24/7 Cloud SQLite DB" data-ar="قاعدة بيانات SQLite سحابية 24/7">24/7 Cloud SQLite DB</span>
        <span class="arch-pill-sub" data-en="Durable Objects persist context &amp; memory even when laptop is closed" data-ar="تخزين دائم للسياق والذاكرة حتى عند إغلاق اللابتوب">Durable Objects persist context &amp; memory even when laptop is closed</span>
      </div>
      <div class="arch-pill">
        <span class="arch-pill-title" data-en="$0 Free Tier" data-ar="الطبقة المجانية $0">$0 Free Tier</span>
        <span class="arch-pill-sub" data-en="Workers Free + free-tier LLM routing with zero silent paid overages" data-ar="Cloudflare Workers المجاني وتوجيه نماذج مجانية بلا تكاليف خفية">Workers Free + free-tier LLM routing with zero silent paid overages</span>
      </div>
      <div class="arch-pill">
        <span class="arch-pill-title" data-en="Zero Secret Exposure" data-ar="صفر تسريب للأسرار">Zero Secret Exposure</span>
        <span class="arch-pill-sub" data-en="Strict CSP, zero PII/tokens in HTML, scoped per-purpose auth" data-ar="سياسة CSP صارمة، بلا مفاتيح أو بيانات شخصية في الواجهة">Strict CSP, zero PII/tokens in HTML, scoped per-purpose auth</span>
      </div>
      <div class="arch-pill">
        <span class="arch-pill-title" data-en="Plugin SDK v1.0" data-ar="حزمة الإضافات SDK v1.0">Plugin SDK v1.0</span>
        <span class="arch-pill-sub" data-en="Zero-dependency ESM SDK for EN/AR Telegram commands &amp; A2A skills" data-ar="حزمة ESM بدون اعتماديات لأوامر تيليجرام ومهارات A2A">Zero-dependency ESM SDK for EN/AR Telegram commands &amp; A2A skills</span>
      </div>
    </section>

    <section class="grid" aria-label="Live Telemetry">
      <article class="card">
        <h2>
          <span data-en="Edge Health (/health)" data-ar="صحة الحافة (/health)">Edge Health (/health)</span>
        </h2>
        <div class="status-line" id="healthStatus">Checking /health...</div>
        <div class="status-meta" id="healthMeta">Same-origin probe</div>
      </article>

      <article class="card">
        <h2>
          <span data-en="Worker Status (/status)" data-ar="حالة العامل (/status)">Worker Status (/status)</span>
        </h2>
        <div class="status-line" id="statusState">Checking /status...</div>
        <div class="status-meta" id="statusMeta">Public liveness metadata</div>
      </article>

      <article class="card">
        <h2>
          <span data-en="A2A Agent Card" data-ar="بطاقة وكيل A2A">A2A Agent Card</span>
        </h2>
        <div class="status-line" id="cardStatus">Checking /.well-known/agent-card.json...</div>
        <div class="status-meta" id="cardMeta">Protocol discovery</div>
      </article>
    </section>

    <section class="card card-spaced">
      <h2 data-en="Public Capability Flags (No Secrets)" data-ar="القدرات العامة المتاحة (بدون أسرار)">Public Capability Flags (No Secrets)</h2>
      <div class="caps-grid">
          ${capabilityPillsHtml}
          <div class="cap-pill ${museClass}" data-cap="muse">
            <span class="cap-dot"></span>
            <span class="cap-name" data-en="Muse Target" data-ar="هدف Muse">Muse Target</span>
            <span class="cap-state" data-en="${escapeHtml(museStatus.en)}" data-ar="${escapeHtml(museStatus.ar)}">${escapeHtml(museStatus.en)}</span>
          </div>
      </div>
    </section>

    <section class="card card-spaced" aria-label="$0 Health and Quota Shield">
      <h2 data-en="$0 Health &amp; Quota Shield" data-ar="درع الصحة والحصة المجانية ($0)">$0 Health &amp; Quota Shield</h2>
      <div class="shield-grid">
        <div class="shield-item">
          <span class="shield-val">100k DO writes/day</span>
          <span class="shield-label" data-en="Free-Tier Durable Object write ceiling" data-ar="حد الكتابة اليومي للطبقة المجانية">Free-Tier Durable Object write ceiling</span>
        </div>
        <div class="shield-item">
          <span class="shield-val">10ms CPU target</span>
          <span class="shield-label" data-en="Workers Free CPU latency budget" data-ar="ميزانية المعالج للطبقة المجانية">Workers Free CPU latency budget</span>
        </div>
        <div class="shield-item">
          <span class="shield-val">0 runtime deps</span>
          <span class="shield-label" data-en="Zero external npm runtime packages" data-ar="صفر حزم تشغيل خارجية">Zero external npm runtime packages</span>
        </div>
        <div class="shield-item">
          <span class="shield-val">${activeFlagsCount}/${capabilities.length} flags active</span>
          <span class="shield-label" data-en="Consolidated feature flags · CSP nonce" data-ar="مؤشرات القدرات الموحدة · CSP nonce">Consolidated feature flags · CSP nonce</span>
        </div>
      </div>
    </section>

    <section class="grid">
      <article class="card">
        <h2 data-en="60-Second Offline Quickstart" data-ar="تجربة محلية في 60 ثانية">60-Second Offline Quickstart</h2>
        <div class="status-meta" data-en="Run locally with Node.js >= 24 and zero API keys:" data-ar="شغّل محلياً باستخدام Node.js >= 24 بدون أي مفاتيح مدفوعة:">Run locally with Node.js >= 24 and zero API keys:</div>
        <pre class="code">node examples/demo.mjs
node examples/custom-plugin-demo.mjs</pre>
      </article>

      <article class="card">
        <h2 data-en="MCP, A2A &amp; $0 User Products" data-ar="روابط MCP و A2A والمنتجات المجانية">MCP, A2A &amp; $0 User Products</h2>
        <div class="links-row">
          <a class="link-chip" href="/health">/health</a>
          <a class="link-chip" href="/status">/status</a>
          <a class="link-chip" href="/.well-known/agent-card.json">/.well-known/agent-card.json</a>
          <a class="link-chip" href="/mcp">/mcp</a>
          <a class="link-chip" href="/a2a">/a2a</a>
          <a class="link-chip" href="${PAGES_URL}#workbench" target="_blank" rel="noopener noreferrer">Interactive Workbench</a>
          <a class="link-chip" href="${REPO_URL}/releases" target="_blank" rel="noopener noreferrer">bridge-rs Rust CLI</a>
          <a class="link-chip" href="${REPO_URL}/blob/main/docs/CODEFORCES-2291-CASE-STUDY.md" target="_blank" rel="noopener noreferrer">CF-2291 Case Study</a>
          <a class="link-chip" href="${CP_CHALLENGES_URL}" target="_blank" rel="noopener noreferrer">codeforces-2291-solver</a>
          <a class="link-chip" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub Repo</a>
          <a class="link-chip" href="${REPO_URL}/blob/main/docs/PLUGIN-SDK.md" target="_blank" rel="noopener noreferrer">Plugin SDK Docs</a>
        </div>
      </article>
    </section>

    <section class="card card-spaced" aria-label="Interactive Command and API Explorer">
      <h2 data-en="Interactive Command &amp; API Explorer" data-ar="مستكشف الأوامر وواجهات API التفاعلي">Interactive Command &amp; API Explorer</h2>
      <div class="explorer-grid">
        <div>
          <div class="status-meta" data-en="Telegram Super-Bot Commands (click Copy to copy command):" data-ar="أوامر بوت تيليجرام الخارق (اضغط نسخ لنسخ الأمر):">Telegram Super-Bot Commands (click Copy to copy command):</div>
          <div class="cmd-list">
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/council &lt;topic&gt;</code>
                <span class="cmd-desc" data-en="Multi-model consensus synthesis" data-ar="تركيب جماعي من عدة نماذج ذكاء اصطناعي">Multi-model consensus synthesis</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/council " data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/deep &lt;question&gt;</code>
                <span class="cmd-desc" data-en="Deep multi-step cloud analysis" data-ar="تحليل سحابي عميق متعدد الخطوات">Deep multi-step cloud analysis</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/deep " data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/image &lt;prompt&gt; · /draw</code>
                <span class="cmd-desc" data-en="Zero-cost Gemini / Flux image generation" data-ar="توليد صور مجاني عبر Gemini / Flux">Zero-cost Gemini / Flux image generation</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/image " data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/voice &lt;text&gt; · /tts</code>
                <span class="cmd-desc" data-en="Expressive native TTS voice replies" data-ar="ردود صوتية طبيعية بتقنية TTS">Expressive native TTS voice replies</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/voice " data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/file · /doc &lt;spec&gt;</code>
                <span class="cmd-desc" data-en="Generate downloadable edge files &amp; docs" data-ar="إنشاء وإرسال ملفات ومستندات من السحابة">Generate downloadable edge files &amp; docs</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/doc " data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/profile · /remember &lt;fact&gt;</code>
                <span class="cmd-desc" data-en="24/7 Cloud SQLite DB user memory &amp; profile" data-ar="ملف المستخدم وذاكرة SQLite السحابية الدائمة">24/7 Cloud SQLite DB user memory &amp; profile</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/remember " data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/agents · /remind &lt;when&gt; &lt;msg&gt;</code>
                <span class="cmd-desc" data-en="Live agent mesh status &amp; bilingual reminders" data-ar="حالة الوكلاء والتذكيرات ثنائية اللغة">Live agent mesh status &amp; bilingual reminders</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/agents" data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
          </div>
        </div>

        <div>
          <div class="status-meta" data-en="Live Public Read-Only curl Checks &amp; Protocol Notes:" data-ar="فحوص curl العامة للقراءة فقط وملاحظات البروتوكول:">Live Public Read-Only curl Checks &amp; Protocol Notes:</div>
          <div class="curl-list">
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/health</code>
                <span class="cmd-desc" data-en="Edge liveness, budget tier &amp; supported modes" data-ar="فحص جاهزية الحافة والأوضاع المدعومة">Edge liveness, budget tier &amp; supported modes</span>
              </div>
              <button type="button" class="copy-btn" data-copy="curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/health" data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/status</code>
                <span class="cmd-desc" data-en="Public worker version &amp; readiness probe" data-ar="إصدار العامل العام وحالة الاستعداد">Public worker version &amp; readiness probe</span>
              </div>
              <button type="button" class="copy-btn" data-copy="curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/status" data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/.well-known/agent-card.json</code>
                <span class="cmd-desc" data-en="A2A v1.0 primary agent discovery card" data-ar="بطاقة اكتشاف وكيل A2A v1.0 الرئيسية">A2A v1.0 primary agent discovery card</span>
              </div>
              <button type="button" class="copy-btn" data-copy="curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/.well-known/agent-card.json" data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/.well-known/agent.json</code>
                <span class="cmd-desc" data-en="A2A alias discovery manifest" data-ar="بيان اكتشاف A2A البديل">A2A alias discovery manifest</span>
              </div>
              <button type="button" class="copy-btn" data-copy="curl -s https://ai-agent-bridge.khaledwalid164.workers.dev/.well-known/agent.json" data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
            <div class="cmd-row">
              <div class="cmd-info">
                <code class="cmd-code">/mcp &amp; /a2a</code>
                <span class="cmd-desc" data-en="MCP OAuth 2.1 Streamable HTTP (/mcp) &amp; A2A JSON-RPC (/a2a) require scoped bearer auth" data-ar="نقطتا MCP (/mcp) وA2A (/a2a) تتطلبان رمز مصادقة مقيّد النطاق">MCP OAuth 2.1 Streamable HTTP (/mcp) &amp; A2A JSON-RPC (/a2a) require scoped bearer auth</span>
              </div>
              <button type="button" class="copy-btn" data-copy="/mcp" data-en="Copy" data-ar="نسخ">Copy</button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <footer class="footer-note">
      <span data-en="Strict read-only edge view · CSP locked · Zero PII or secrets" data-ar="عرض للقراءة فقط · سياسة أمان صارمة · بدون بيانات شخصية أو أسرار">Strict read-only edge view · CSP locked · Zero PII or secrets</span>
      <span>AI-Agent-Bridge v${BRIDGE_VERSION}</span>
    </footer>
  </div>

  <script nonce="${safeNonce}">
    (function () {
      var currentLang = 'en';
      var buttons = document.querySelectorAll('.lang-btn');

      function applyLang(lang) {
        currentLang = lang === 'ar' ? 'ar' : 'en';
        document.documentElement.lang = currentLang;
        document.documentElement.dir = currentLang === 'ar' ? 'rtl' : 'ltr';
        buttons.forEach(function (btn) {
          btn.classList.toggle('active', btn.getAttribute('data-lang') === currentLang);
        });
        document.querySelectorAll('[data-en][data-ar]').forEach(function (el) {
          el.textContent = el.getAttribute(currentLang === 'ar' ? 'data-ar' : 'data-en');
        });
      }

      buttons.forEach(function (btn) {
        btn.addEventListener('click', function () {
          applyLang(btn.getAttribute('data-lang'));
        });
      });

      function copyWithFallback(text) {
        if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(text).catch(function () {
            return legacyCopy(text);
          });
        }
        return Promise.resolve(legacyCopy(text));
      }

      function legacyCopy(text) {
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        } catch (_e) {
          /* ignore clipboard fallback errors */
        }
      }

      document.querySelectorAll('.copy-btn[data-copy]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var value = btn.getAttribute('data-copy') || '';
          copyWithFallback(value).then(function () {
            btn.classList.add('copied');
            btn.textContent = currentLang === 'ar' ? 'تم النسخ' : 'Copied';
            setTimeout(function () {
              btn.classList.remove('copied');
              btn.textContent = btn.getAttribute(currentLang === 'ar' ? 'data-ar' : 'data-en') || 'Copy';
            }, 1400);
          });
        });
      });

      function probeJson(url, onSuccess, onFailure) {
        if (typeof fetch !== 'function') {
          onFailure('Offline fallback');
          return;
        }
        fetch(url, { headers: { accept: 'application/json' }, signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then(onSuccess)
          .catch(function (err) {
            onFailure(err && err.message ? err.message : 'Offline fallback');
          });
      }

      probeJson(
        '/health',
        function (data) {
          document.getElementById('healthStatus').textContent = data && data.ok ? 'ONLINE (' + (data.budget || '$0') + ')' : 'DEGRADED';
          var modes = Array.isArray(data && data.modes) ? data.modes.join(', ') : 'router, council';
          document.getElementById('healthMeta').textContent = 'A2A ' + (data && data.a2a ? data.a2a : 'v1.0') + ' · Modes: ' + modes;
        },
        function (reason) {
          document.getElementById('healthStatus').textContent = 'OFFLINE / FALLBACK';
          document.getElementById('healthMeta').textContent = 'Probe unavailable (' + reason + ')';
        }
      );

      probeJson(
        '/status',
        function (data) {
          document.getElementById('statusState').textContent = data && data.ok ? 'READY (' + (data.budget || '$0') + ')' : 'ACTIVE';
          var ver = data && data.worker_version && data.worker_version.id ? String(data.worker_version.id).slice(0, 12) : '${version}';
          document.getElementById('statusMeta').textContent = 'Version: ' + ver;
        },
        function (reason) {
          document.getElementById('statusState').textContent = 'OFFLINE / FALLBACK';
          document.getElementById('statusMeta').textContent = 'Probe unavailable (' + reason + ')';
        }
      );

      probeJson(
        '/.well-known/agent-card.json',
        function (data) {
          document.getElementById('cardStatus').textContent = (data && data.name ? data.name : 'AI-Agent-Bridge') + ' v' + (data && data.version ? data.version : '1.0.0');
          var count = Array.isArray(data && data.skills) ? data.skills.length : 0;
          document.getElementById('cardMeta').textContent = 'A2A discovery OK · ' + count + ' advertised skill(s)';
        },
        function (reason) {
          document.getElementById('cardStatus').textContent = 'OFFLINE / FALLBACK';
          document.getElementById('cardMeta').textContent = 'Card unavailable (' + reason + ')';
        }
      );
    })();
  </script>
</body>
</html>
`;
}

export function handleEdgeDashboardRequest(request, env = {}) {
  const method = String(request?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        allow: 'GET, HEAD',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const nonce = generateCspNonce();
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': buildEdgeDashboardCsp(nonce),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  };

  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }

  const html = renderDashboardHtml(env, nonce);
  return new Response(html, { status: 200, headers });
}

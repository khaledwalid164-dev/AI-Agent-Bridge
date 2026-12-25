import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  EDGE_DASHBOARD_CSP,
  handleEdgeDashboardRequest,
} from '../src/edge-dashboard.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('W17-D Edge Dashboard: includes Command Explorer, copy handlers, 24/7 Cloud SQLite DB, strict CSP, and zero canary leak', async () => {
  const canaryEnv = {
    CF_VERSION_METADATA: { id: '<img src=x onerror=alert(1)>' },
    TELEGRAM_BOT_TOKEN: 'CANARY_TG_TOKEN_W17',
    GEMINI_API_KEY: 'CANARY_GEMINI_W17',
    BRIDGE_MASTER_TOKEN: 'CANARY_BRIDGE_MASTER_W17',
    DAEMON_SECRET: 'CANARY_DAEMON_W17',
    OWNER_CHAT_ID: 'CANARY_OWNER_W17',
    ADMIN_EMAIL: 'canary-w17@example.invalid',
    MUSE_ENABLED: '0',
  };

  const req = new Request('https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard', { method: 'GET' });
  const res = handleEdgeDashboardRequest(req, canaryEnv);

  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') || '';
  assert.equal(csp.includes('unsafe-inline'), false);
  assert.match(csp, /script-src 'nonce-[A-Za-z0-9_-]+'/);
  assert.match(csp, /style-src 'nonce-[A-Za-z0-9_-]+'/);
  assert.equal(EDGE_DASHBOARD_CSP.includes('unsafe-inline'), false);

  const html = await res.text();

  // Architecture pill cards
  assert.match(html, /24\/7 Cloud SQLite DB/);
  assert.match(html, /\$0 Free Tier/);
  assert.match(html, /Zero Secret Exposure/);
  assert.match(html, /Plugin SDK v1\.0/);

  // Command Explorer Telegram commands & curl probes
  for (const cmd of ['/council', '/deep', '/image', '/draw', '/voice', '/tts', '/file', '/doc', '/profile', '/remember', '/agents', '/remind']) {
    assert.ok(html.includes(cmd), `dashboard missing command: ${cmd}`);
  }
  for (const probe of ['/health', '/status', '/.well-known/agent-card.json', '/.well-known/agent.json', '/mcp', '/a2a']) {
    assert.ok(html.includes(probe), `dashboard missing endpoint note: ${probe}`);
  }

  // Copy button handlers with navigator.clipboard + safe fallback
  assert.match(html, /class="copy-btn"/);
  assert.match(html, /data-copy=/);
  assert.match(html, /navigator\.clipboard/);
  assert.match(html, /execCommand\('copy'\)/);

  // XSS escaping & zero canary leaks
  assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
  assert.equal(html.includes('&lt;img src=x onerror=alert(1)&gt;'), true);
  for (const canary of [
    'CANARY_TG_TOKEN_W17',
    'CANARY_GEMINI_W17',
    'CANARY_BRIDGE_MASTER_W17',
    'CANARY_DAEMON_W17',
    'CANARY_OWNER_W17',
    'canary-w17@example.invalid',
  ]) {
    assert.equal(html.includes(canary), false, `canary leaked into dashboard HTML: ${canary}`);
  }
});

test('W17-D README.md & README.ar.md: contain v3.19.0, live /dashboard, Pages URL, PLUGIN-SDK.md, and Telegram command table', () => {
  const readmeEn = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const readmeAr = readFileSync(path.join(ROOT, 'README.ar.md'), 'utf8');

  for (const [name, content] of [['README.md', readmeEn], ['README.ar.md', readmeAr]]) {
    assert.ok(content.includes('v3.19.0'), `${name} missing v3.19.0`);
    assert.ok(content.includes('https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard'), `${name} missing live /dashboard URL`);
    assert.ok(content.includes('https://khaledwalid164-dev.github.io/AI-Agent-Bridge/'), `${name} missing Pages URL`);
    assert.ok(content.includes('docs/PLUGIN-SDK.md'), `${name} missing docs/PLUGIN-SDK.md`);
    assert.ok(content.includes('npm run init'), `${name} missing npm run init`);
    assert.ok(content.includes('node examples/demo.mjs'), `${name} missing zero-key demo`);
    assert.ok(content.includes('paused_by_owner'), `${name} missing Muse paused_by_owner note`);

    for (const cmd of ['/council', '/deep', '/image', '/draw', '/img', '/voice', '/tts', '/say', '/file', '/doc', '/profile', '/remember', '/agents', '/remind', '/fx', '/weather', '/paper']) {
      assert.ok(content.includes(cmd), `${name} missing Telegram command table entry: ${cmd}`);
    }
  }
});

test('W17-D docs/index.html: updated to v3.19.0 with /profile, /remember, /dashboard, and fastmcp>=3.4.10', () => {
  const html = readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  assert.match(html, /v3\.19\.0/);
  assert.ok(html.includes('/profile'), 'docs/index.html missing /profile');
  assert.ok(html.includes('/remember'), 'docs/index.html missing /remember');
  assert.ok(html.includes('/dashboard'), 'docs/index.html missing /dashboard');
  assert.ok(html.includes('24/7 Cloud SQLite DB'), 'docs/index.html missing 24/7 Cloud SQLite DB');
  assert.match(html, /Egyptian Arabic/i);
  assert.ok(
    html.includes('fastmcp>=3.4.10') || html.includes('fastmcp&gt;=3.4.10'),
    'docs/index.html missing fastmcp>=3.4.10',
  );
  assert.ok(html.includes('GHSA-7xgj-8392-5q4r'), 'docs/index.html missing GHSA-7xgj-8392-5q4r');
});

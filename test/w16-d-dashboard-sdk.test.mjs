import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  EDGE_DASHBOARD_CSP,
  handleEdgeDashboardRequest,
} from '../src/edge-dashboard.mjs';
import {
  SDK_VERSION,
  createPluginRegistry,
  defineAgentSkill,
  defineBridgePlugin,
  defineTelegramCommand,
  validatePluginManifest,
} from '../sdk/plugin-sdk.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('Edge Dashboard: GET /dashboard returns 200 HTML with strict security headers and EN/AR markers', async () => {
  const req = new Request('https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard', { method: 'GET' });
  const res = handleEdgeDashboardRequest(req, {
    CF_VERSION_METADATA: { id: '025f48f2-abcd-1234' },
    GEMINI_API_KEY: 'dummy-unused-key',
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  const csp = res.headers.get('content-security-policy') || '';
  assert.equal(csp.includes('unsafe-inline'), false);
  const nonceMatch = csp.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/);
  assert.ok(nonceMatch, `expected per-request script-src nonce in CSP: ${csp}`);
  assert.match(csp, new RegExp(`style-src 'nonce-${nonceMatch[1]}'`));
  assert.equal(EDGE_DASHBOARD_CSP.includes('unsafe-inline'), false);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const html = await res.text();
  assert.ok(html.includes(`<style nonce="${nonceMatch[1]}">`));
  assert.ok(html.includes(`<script nonce="${nonceMatch[1]}">`));
  assert.match(html, /AI Agent Bridge/);
  assert.match(html, /data-lang="en"/);
  assert.match(html, /data-lang="ar"/);
  assert.match(html, /dir === 'ar' \? 'rtl' : 'ltr'|'rtl'/);
  assert.match(html, /Paused by owner/);
  assert.match(html, /025f48f2-abcd-1234/);
  assert.match(html, /node examples\/demo\.mjs/);
  assert.match(html, /node examples\/custom-plugin-demo\.mjs/);
  assert.match(html, /https:\/\/github\.com\/khaledwalid164-dev\/AI-Agent-Bridge/);
});

test('Edge Dashboard: HEAD returns 200 with empty body and POST returns 405', async () => {
  const headRes = handleEdgeDashboardRequest(
    new Request('https://example.com/dashboard', { method: 'HEAD' }),
    {},
  );
  assert.equal(headRes.status, 200);
  const headCsp = headRes.headers.get('content-security-policy') || '';
  assert.equal(headCsp.includes('unsafe-inline'), false);
  assert.match(headCsp, /script-src 'nonce-[A-Za-z0-9_-]+'/);
  assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await headRes.text(), '');

  const postRes = handleEdgeDashboardRequest(
    new Request('https://example.com/dashboard', { method: 'POST' }),
    {},
  );
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get('allow'), 'GET, HEAD');
});

test('Edge Dashboard: HTML-escapes CF_VERSION_METADATA.id and leaks ZERO env canary secrets', async () => {
  const canaryEnv = {
    CF_VERSION_METADATA: { id: '<script>alert("xss")</script>' },
    TELEGRAM_BOT_TOKEN: 'CANARY_TG_SECRET_9991',
    GEMINI_API_KEY: 'CANARY_GEMINI_KEY_8882',
    BRIDGE_MASTER_TOKEN: 'CANARY_MASTER_TOKEN_7773',
    DAEMON_SECRET: 'CANARY_DAEMON_SECRET_6664',
    OWNER_CHAT_ID: 'CANARY_OWNER_CHAT_5555',
    ADMIN_EMAIL: 'canary-pii@example.invalid',
    MUSE_ENABLED: '0',
  };

  const res = handleEdgeDashboardRequest(
    new Request('https://example.com/dashboard', { method: 'GET' }),
    canaryEnv,
  );
  const html = await res.text();

  assert.equal(html.includes('<script>alert("xss")</script>'), false);
  assert.equal(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), true);

  for (const canary of [
    'CANARY_TG_SECRET_9991',
    'CANARY_GEMINI_KEY_8882',
    'CANARY_MASTER_TOKEN_7773',
    'CANARY_DAEMON_SECRET_6664',
    'CANARY_OWNER_CHAT_5555',
    'canary-pii@example.invalid',
    'TELEGRAM_BOT_TOKEN',
    'BRIDGE_MASTER_TOKEN',
  ]) {
    assert.equal(html.includes(canary), false, `secret canary leaked in dashboard HTML: ${canary}`);
  }
  assert.equal(html.includes('Paused by owner'), true);
});

test('Plugin SDK: validatePluginManifest enforces schema, $0 costTier, permissions, and reserved commands', () => {
  assert.equal(SDK_VERSION, '1.0.0');

  const valid = validatePluginManifest({
    id: 'chem-tools',
    version: '1.2.3',
    name: 'Chem Tools',
    costTier: 'free',
    permissions: ['net:public', 'ai:read'],
    commands: [
      { name: 'molar_mass', handler: async () => '18.015' },
    ],
    skills: [
      { id: 'calc_mw', handler: async () => ({ mw: 18.015 }) },
    ],
  });
  assert.deepEqual(valid, { ok: true, errors: [] });

  const badId = validatePluginManifest({ id: 'Bad_Plugin!', version: '1.0.0', name: 'Bad' });
  assert.equal(badId.ok, false);
  assert.match(badId.errors.join(' '), /kebab-case/);

  const paid = validatePluginManifest({ id: 'paid-plugin', version: '1.0.0', name: 'Paid', costTier: 'paid' });
  assert.equal(paid.ok, false);
  assert.match(paid.errors.join(' '), /free/);

  const paidFlagFalse = validatePluginManifest({
    id: 'paid-plugin',
    version: '1.0.0',
    name: 'Paid',
    costTier: 'paid',
    allowPaid: false,
  });
  assert.equal(paidFlagFalse.ok, false);

  const reservedCollision = validatePluginManifest({
    id: 'hijack-start',
    version: '1.0.0',
    name: 'Hijack',
    commands: [{ name: 'status', handler: async () => 'nope' }],
  });
  assert.equal(reservedCollision.ok, false);
  assert.match(reservedCollision.errors.join(' '), /reserved/);

  const badPermission = validatePluginManifest({
    id: 'perm-test',
    version: '1.0.0',
    name: 'Perm Test',
    permissions: ['fs:root'],
  });
  assert.equal(badPermission.ok, false);
  assert.match(badPermission.errors.join(' '), /allowlist/);
});

test('Plugin SDK: registry registers, detects conflicts, guards ownerOnly, and enforces bounded timeout', async () => {
  const registry = createPluginRegistry({ maxTimeoutMs: 30 });

  const pluginA = defineBridgePlugin({
    id: 'alpha-tools',
    name: 'Alpha Tools',
    version: '1.0.0',
    commands: [
      defineTelegramCommand({
        name: 'hello_alpha',
        description: 'Say hello',
        descriptionAr: 'قل مرحبا',
        handler: async ({ name = 'world' } = {}) => `hello ${name}`,
      }),
      defineTelegramCommand({
        name: 'owner_diag',
        description: 'Owner diagnostic',
        ownerOnly: true,
        handler: async () => 'owner-ok',
      }),
      defineTelegramCommand({
        name: 'slow_cmd',
        description: 'Slow command',
        handler: async () => new Promise(resolve => setTimeout(() => resolve('late'), 250)),
      }),
    ],
    skills: [
      defineAgentSkill({
        id: 'double_num',
        title: 'Double Number',
        description: 'Doubles a number',
        tags: ['math'],
        handler: async ({ n }) => n * 2,
      }),
    ],
  });

  registry.register(pluginA);
  assert.equal(registry.listPlugins().length, 1);
  assert.equal(registry.listCommands().length, 3);
  assert.equal(registry.listSkills().length, 1);

  assert.equal(await registry.runCommand('hello_alpha', { name: 'Khaled' }), 'hello Khaled');
  assert.equal(await registry.runSkill('double_num', { n: 21 }), 42);

  await assert.rejects(
    () => registry.runCommand('owner_diag', { isOwner: false }),
    /ownerOnly/i,
  );
  assert.equal(await registry.runCommand('owner_diag', { isOwner: true }), 'owner-ok');

  await assert.rejects(
    () => registry.runCommand('slow_cmd'),
    /timed out/i,
  );

  // Command conflict detection
  assert.throws(
    () =>
      registry.register(
        defineBridgePlugin({
          id: 'beta-tools',
          name: 'Beta Tools',
          version: '1.0.0',
          commands: [
            defineTelegramCommand({
              name: 'hello_alpha',
              description: 'Conflicting command',
              handler: async () => 'conflict',
            }),
          ],
        }),
      ),
    /conflicts/i,
  );

  // Skill conflict detection
  assert.throws(
    () =>
      registry.register(
        defineBridgePlugin({
          id: 'gamma-tools',
          name: 'Gamma Tools',
          version: '1.0.0',
          skills: [
            defineAgentSkill({
              id: 'double_num',
              title: 'Duplicate Skill',
              description: 'Conflicts with alpha',
              handler: async () => 0,
            }),
          ],
        }),
      ),
    /conflicts/i,
  );
});

test('Showcase docs/index.html: updated to v3.14.0 with /dashboard and PLUGIN-SDK.md links', () => {
  const html = readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  assert.match(html, /v3\.14\.0/);
  assert.doesNotMatch(html, /v3\.13\.0/);
  assert.match(html, /https:\/\/ai-agent-bridge\.khaledwalid164\.workers\.dev\/dashboard/);
  assert.match(html, /PLUGIN-SDK\.md/);
});

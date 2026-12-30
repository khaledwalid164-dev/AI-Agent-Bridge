import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildWwwAuthenticateHeader } from '../src/oauth-mcp.mjs';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('deep-sweep: WWW-Authenticate has no hardcoded production origin fallback', () => {
  assert.throws(() => buildWwwAuthenticateHeader(null), /explicit origin/);
  assert.match(buildWwwAuthenticateHeader('https://example.test'), /example\.test/);
  assert.doesNotMatch(read('src/oauth-mcp.mjs'), /origin \|\| 'https:\/\/ai-agent-bridge/);
});

test('deep-sweep: legacy shared secret retirable only strict + all purpose tokens', () => {
  const src = read('src/ingress.mjs') + read('src/ingress-helpers.mjs'); // expand-2323 extraction
  assert.match(src, /SCOPED_TOKENS_STRICT/);
  assert.match(src, /legacyShared\)\s*\n?\s*\.every/);
  assert.doesNotMatch(src, /if \(!hmac \|\| !daemon/);
});

test('deep-sweep: authorize rate peek-then-bump, global deny does not burn IP quota', () => {
  const src = read('src/oauth-state-do.mjs');
  const seg = src.slice(src.indexOf('checkOAuthAuthorizeRate'), src.indexOf('consumeOAuthConsent'));
  assert.ok(seg.indexOf("peek('authorize:__global__'") < seg.indexOf('bump(ipKey'), seg);
});

test('deep-sweep: vault spawn timeout + daemon child env/output caps', () => {
  assert.match(read('scripts/lib/vault-secret.mjs'), /timeout: 15_000/);
  // root0919 Track C: scripts/local-daemon.mjs is a shim over the
  // canonical local/daemon.mjs; the child-output cap lives in the
  // canonical provider spawn (scripts/bridge-router.mjs runProvider).
  const daemon = read('scripts/local-daemon.mjs');
  assert.match(daemon, /processClaimedJob/);
  assert.doesNotMatch(daemon, /env: \{\s*\n\s*\.\.\.process\.env,/);
  const router = read('scripts/bridge-router.mjs') + read('scripts/bridge-router-core.mjs'); // wave34 cycle-break extraction
  assert.match(router, /MAX_CHILD_OUTPUT = 1024 \* 1024/);
  assert.match(router, /outputOverflow/);
});

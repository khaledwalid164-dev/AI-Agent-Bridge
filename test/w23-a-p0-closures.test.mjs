import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  PRIVACY_DELETE_TABLES,
  deleteClientPrivacyData as deletePrivacyStore,
  exportClientPrivacyData as exportPrivacyStore,
} from '../src/client-privacy-store.mjs';
import {
  deleteClientPrivacyData as deletePrivacyMaint,
  exportClientPrivacyData as exportPrivacyMaint,
} from '../src/worker-quota-maintenance.mjs';
import { SYSTEM_RULES } from '../src/task-taxonomy.mjs';
import { telegramChatContextStore } from '../src/telegram-context.mjs';
import { testReportFailure } from '../src/output-classifier-extra.mjs';
import { executeOnCloud } from '../src/cloud-executor.mjs';
import {
  MAX_PATTERN_LENGTH,
  MAX_PATTERN_SUBJECT_LENGTH,
  isSafePattern,
  validateAgainstSchema,
} from '../src/expected-output.mjs';
import { signAgentCard } from '../src/security.mjs';
import { verifyA2aEndpoints } from '../scripts/verify-a2a.mjs';
import { executeTelegramLifeCommand } from '../src/telegram-life-handlers.mjs';
import { ensureRemindersSchema, listReminders } from '../src/telegram-reminders.mjs';
import {
  handleTelegramPlansAndStudyCommand,
  listClientPlans,
} from '../src/telegram-companion-planner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);
const TEMP_BASE = existsSync('E:\\AI-Workspace\\tmp') ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();

function makeSqlShim(db) {
  return {
    exec(query, ...params) {
      const q = String(query).trim();
      const stmt = db.prepare(q);
      if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(q)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0, changes: 0 };
      }
      const info = stmt.run(...params);
      return { toArray: () => [], rowsWritten: Number(info.changes || 0), changes: Number(info.changes || 0) };
    },
  };
}

function setupFullPrivacyDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE client_profiles (user_id TEXT, chat_id TEXT, preferred_name TEXT, preferred_model TEXT, onboarding_stage TEXT, digest_enabled INTEGER DEFAULT 0, updated_at INTEGER, memory_opt_in INTEGER DEFAULT 0, retention_days INTEGER DEFAULT 30, PRIMARY KEY (user_id, chat_id));
    CREATE TABLE telegram_users (user_id TEXT, chat_id TEXT, handle_masked TEXT, display_name TEXT, first_seen_at INTEGER, last_seen_at INTEGER, message_count INTEGER, active_days_count INTEGER, streak_days INTEGER, activity_status TEXT, PRIMARY KEY (user_id, chat_id));
    CREATE TABLE telegram_user_events (id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, media_type TEXT, topics_json TEXT, created_at INTEGER);
    CREATE TABLE telegram_user_interests (user_id TEXT, chat_id TEXT, topic TEXT, category TEXT, score REAL, hit_count INTEGER, last_seen_at INTEGER);
    CREATE TABLE client_memory_notes (id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, memory_type TEXT, content TEXT, confidence_score REAL, is_verified INTEGER, created_at INTEGER, expires_at INTEGER);
    CREATE TABLE client_plans (id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, title TEXT, task_prompt TEXT, cadence_minutes INTEGER, next_run_at INTEGER, status TEXT, last_run_at INTEGER, last_summary TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE sent_digests (id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, topic TEXT, summary TEXT, sent_at INTEGER);
    CREATE TABLE conversation_turns (id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, role TEXT, content TEXT, provider TEXT, execution_plane TEXT, created_at INTEGER);
    CREATE TABLE telegram_chat_context (user_id TEXT, chat_id TEXT, summary_text TEXT, recent_turns_json TEXT, active_tasks_json TEXT, media_refs_json TEXT, turn_count INTEGER, updated_at INTEGER, expires_at INTEGER, PRIMARY KEY (user_id, chat_id));
    CREATE TABLE user_preferences (channel TEXT, user_id TEXT, display_name TEXT, language TEXT, preferred_channel TEXT, preferred_format TEXT, proactive_opt_in INTEGER, quiet_hours_utc TEXT, muted_topics_json TEXT, updated_at TEXT, PRIMARY KEY (channel, user_id));
    CREATE TABLE cross_channel_interests (channel TEXT, user_id TEXT, topic TEXT, category TEXT, score REAL, hit_count INTEGER, confidence REAL, source TEXT, sentiment TEXT, last_seen_at TEXT, PRIMARY KEY (channel, user_id, topic));
    CREATE TABLE proactive_recommendations (id TEXT PRIMARY KEY, channel TEXT, user_id TEXT, topic TEXT, category TEXT, title TEXT, suggestion_text TEXT, reason TEXT, status TEXT, created_at TEXT, sent_at TEXT);
    CREATE TABLE telegram_album_buffer (album_key TEXT PRIMARY KEY, status TEXT, flush_at INTEGER, item_count INTEGER, payload_json TEXT, attempts INTEGER, last_error TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE telegram_inbox (update_id INTEGER PRIMARY KEY, status TEXT, payload_json TEXT, attempts INTEGER, next_attempt_at INTEGER, last_error TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE bridge_meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  const sql = makeSqlShim(db);
  ensureRemindersSchema(sql);
  return { db, sql };
}

test('PRIV-01 & P6-CORE-02: privacy export/delete unify all 15 tables + telegramChatContextStore and isolate tenants', () => {
  for (const tbl of ['user_preferences', 'cross_channel_interests', 'proactive_recommendations', 'telegram_album_buffer', 'telegram_inbox']) {
    assert.ok(PRIVACY_DELETE_TABLES.includes(tbl), `PRIVACY_DELETE_TABLES missing ${tbl}`);
    assert.ok(SYSTEM_RULES.guest_privacy_b25.self_service_delete_tables.includes(tbl), `SYSTEM_RULES missing ${tbl}`);
  }

  for (const [label, exportFn, deleteFn] of [
    ['store', exportPrivacyStore, deletePrivacyStore],
    ['maint', exportPrivacyMaint, deletePrivacyMaint],
  ]) {
    const { db, sql } = setupFullPrivacyDb();
    const now = Date.now();
    const iso = new Date(now).toISOString();

    for (const [uid, cid] of [['u1', 'u1'], ['u2', 'u2']]) {
      db.prepare('INSERT INTO client_profiles(user_id,chat_id,onboarding_stage,digest_enabled,updated_at,memory_opt_in,retention_days) VALUES(?,?,?,?,?,?,?)')
        .run(uid, cid, 'named', 1, now, 1, 30);
      db.prepare('INSERT INTO user_preferences VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run('telegram', uid, `User-${uid}`, 'en', 'telegram', 'concise', 1, null, '[]', iso);
      db.prepare('INSERT INTO cross_channel_interests VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run('telegram', uid, `topic-${uid}`, 'tech', 2.5, 3, 0.9, 'telegram', 'like', iso);
      db.prepare('INSERT INTO proactive_recommendations VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(`rec-${uid}`, 'telegram', uid, `topic-${uid}`, 'tech', `Title ${uid}`, 'Suggestion', 'interest', 'queued', iso, null);
      db.prepare('INSERT INTO telegram_album_buffer VALUES(?,?,?,?,?,?,?,?,?)')
        .run(`${cid}::grp-${uid}`, 'buffered', now + 1000, 1, JSON.stringify([{ message: { message_id: 1, from: { id: uid }, chat: { id: cid } } }]), 0, null, now, now);
      db.prepare('INSERT INTO telegram_inbox VALUES(?,?,?,?,?,?,?,?)')
        .run(uid === 'u1' ? 1001 : 2002, 'pending', JSON.stringify({ update_id: uid === 'u1' ? 1001 : 2002, message: { from: { id: uid }, chat: { id: cid }, text: 'hi' } }), 0, now, null, now, now);
    }

    telegramChatContextStore._chats.delete('u1');
    telegramChatContextStore._chats.delete('u2');
    telegramChatContextStore.recordTurn({ chatId: 'u1', text: 'u1 private turn', now });
    telegramChatContextStore.recordTurn({ chatId: 'u2', text: 'u2 private turn', now });

    const exp = exportFn(sql, 'u1', 'u1');
    assert.equal(exp.user_preferences.length, 1, label);
    assert.equal(exp.cross_channel_interests.length, 1, label);
    assert.equal(exp.proactive_recommendations.length, 1, label);
    assert.equal(exp.telegram_album_buffer.length, 1, label);
    assert.equal(exp.telegram_inbox.length, 1, label);

    const del = deleteFn(sql, 'u1', 'u1');
    assert.equal(del.ok, true, label);
    assert.equal(del.deleted, true, label);
    assert.equal(telegramChatContextStore._chats.has('u1'), false, `${label}: u1 evicted from telegramChatContextStore`);
    assert.equal(telegramChatContextStore._chats.has('u2'), true, `${label}: u2 retained in telegramChatContextStore`);

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_preferences WHERE user_id='u1'").get().n, 0, label);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cross_channel_interests WHERE user_id='u1'").get().n, 0, label);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM proactive_recommendations WHERE user_id='u1'").get().n, 0, label);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_album_buffer WHERE album_key LIKE 'u1:%'").get().n, 0, label);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_inbox WHERE update_id=1001').get().n, 0, label);

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_preferences WHERE user_id='u2'").get().n, 1, label);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cross_channel_interests WHERE user_id='u2'").get().n, 1, label);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM proactive_recommendations WHERE user_id='u2'").get().n, 1, label);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_album_buffer WHERE album_key LIKE 'u2:%'").get().n, 1, label);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_inbox WHERE update_id=2002').get().n, 1, label);

    telegramChatContextStore._chats.delete('u2');
    db.close();
  }

  // Minimal DB tolerates missing optional tables without crashing
  const minDb = new DatabaseSync(':memory:');
  minDb.exec('CREATE TABLE client_profiles (user_id TEXT, chat_id TEXT, onboarding_stage TEXT, digest_enabled INTEGER, updated_at INTEGER, memory_opt_in INTEGER DEFAULT 0, retention_days INTEGER DEFAULT 30, PRIMARY KEY (user_id, chat_id));');
  const minSql = makeSqlShim(minDb);
  assert.deepEqual(exportPrivacyStore(minSql, 'ghost', 'ghost'), {});
  assert.equal(deletePrivacyStore(minSql, 'ghost', 'ghost').ok, true);
  minDb.close();

  // Schema drift (no such column) fails closed
  const driftDb = new DatabaseSync(':memory:');
  driftDb.exec('CREATE TABLE user_preferences (user_id TEXT);');
  const driftSql = makeSqlShim(driftDb);
  assert.equal(exportPrivacyStore(driftSql, 'u1', 'u1').ok, false);
  assert.equal(deletePrivacyStore(driftSql, 'u1', 'u1').ok, false);
  driftDb.close();
});

test('REDOS-01: testReportFailure error-summary regex is strictly linear (<5ms on 8KB adversarial input)', () => {
  assert.equal(testReportFailure('', '✖ 3 problems (2 errors, 1 warning)'), true);
  assert.equal(testReportFailure('', '  4 problems (1 error, 3 warnings)'), true);
  assert.equal(testReportFailure('', '0 problems (0 errors, 0 warnings)'), false);

  const payloads = [
    `${' \t '.repeat(2750)}!`,
    `${'1 2 '.repeat(2048)}problems`,
    `${'✖ '.repeat(4096)}0 problems (0 errors)`,
  ];
  for (const payload of payloads) {
    const start = performance.now();
    const res = testReportFailure('', payload);
    const elapsedMs = performance.now() - start;
    assert.equal(res, false);
    assert.ok(elapsedMs < 5, `testReportFailure took ${elapsedMs.toFixed(2)}ms on 8KB adversarial payload`);
  }
});

test('AI-01: chatgpt-cloud gates api.openai.com behind ALLOW_PAID_OPENAI=1 and routes to $0 Groq/OVHCloud by default', async () => {
  const seenUrls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes('api.groq.com')) {
      return Response.json({ choices: [{ message: { content: '4' } }] });
    }
    if (u.includes('api.openai.com')) {
      return Response.json({ choices: [{ message: { content: 'paid-4' }, finish_reason: 'stop' }] });
    }
    return new Response('unexpected', { status: 500 });
  };

  const gatedRes = await executeOnCloud({
    job: { idempotency_key: 'ai01-1', target_agent: 'chatgpt-cloud', task: '2+2', source: 'telegram' },
    env: { OPENAI_API_KEY: 'fixture-openai-key', GROQ_API_KEY: 'fixture-groq-key' },
    fetchImpl,
  });
  assert.equal(gatedRes.provider, 'groq');
  assert.equal(gatedRes.fallback_from, 'paid_openai_gated_off');
  assert.equal(seenUrls.some(u => u.includes('api.openai.com')), false);

  seenUrls.length = 0;
  const zeroRes = await executeOnCloud({
    job: { idempotency_key: 'ai01-2', target_agent: 'chatgpt-cloud', task: '2+2', source: 'telegram' },
    env: { OPENAI_API_KEY: 'fixture-openai-key', ALLOW_PAID_OPENAI: '0', GROQ_API_KEY: 'fixture-groq-key' },
    fetchImpl,
  });
  assert.equal(zeroRes.provider, 'groq');
  assert.equal(seenUrls.some(u => u.includes('api.openai.com')), false);

  seenUrls.length = 0;
  const paidRes = await executeOnCloud({
    job: { idempotency_key: 'ai01-3', target_agent: 'chatgpt-cloud', task: '2+2', source: 'telegram' },
    env: { OPENAI_API_KEY: 'fixture-openai-key', ALLOW_PAID_OPENAI: '1', GROQ_API_KEY: 'fixture-groq-key' },
    fetchImpl,
  });
  assert.equal(paidRes.provider, 'openai');
  assert.equal(seenUrls.some(u => u.includes('api.openai.com')), true);
});

test('RES-01: isSafePattern rejects nested/brace/overlapping ReDoS patterns in <5ms and enforces 128/4096 caps', () => {
  assert.equal(MAX_PATTERN_LENGTH, 128);
  assert.equal(MAX_PATTERN_SUBJECT_LENGTH, 4096);

  const unsafePatterns = [
    '^((a+)b?)+$',
    '^(a{1,}){1,}$',
    '^([a-z]+)+$',
    '^(a?)+$',
    '^((a|aa))+$',
    '(a|aa){2,}',
    '([a-z]|[e-h])+',
    '(\\d|[0-9])+',
    '^[a-z]+[a-f]+$',
    '^\\s*\\S?\\s*$',
    'a'.repeat(129),
  ];
  for (const pat of unsafePatterns) {
    const t0 = performance.now();
    const ok = isSafePattern(pat);
    const dt = performance.now() - t0;
    assert.equal(ok, false, `Expected unsafe pattern rejected: ${pat}`);
    assert.ok(dt < 5, `isSafePattern(${pat}) took ${dt.toFixed(2)}ms`);
  }

  for (const safe of ['^(ok|error)$', '(foo|bar)+', '(foo|bar){10}', '^[a-z0-9._-]+@[a-z0-9.-]+\\.[a-z]{2,}$']) {
    assert.equal(isSafePattern(safe), true, `Expected safe pattern allowed: ${safe}`);
  }

  const subjectFail = validateAgainstSchema('x'.repeat(4097), { type: 'string', pattern: '^[a-z]+$' });
  assert.equal(subjectFail.ok, false);
  assert.ok(subjectFail.errors.some(e => e.startsWith('pattern_subject_too_long')));
});

test('SCR-01: verify-a2a.mjs verifies ES256 JWS signatures against same-origin JWKS and fails closed on tampering', async () => {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const privJwk = { ...(await crypto.subtle.exportKey('jwk', privateKey)), kid: 'test-es256-1', alg: 'ES256', use: 'sig' };
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'test-es256-1', alg: 'ES256', use: 'sig' };

  const baseCard = {
    name: 'AI-Agent-Bridge',
    version: '1.0.0',
    supportedInterfaces: [{ url: 'https://example.test/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  };
  const validSig = await signAgentCard(baseCard, JSON.stringify(privJwk), JSON.stringify(pubJwk));
  let mode = 'valid';

  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/.well-known/jwks.json') {
      if (mode === 'missing-jwks') { res.statusCode = 404; res.end('{}'); return; }
      res.end(JSON.stringify({ keys: mode === 'empty-jwks' ? [] : [pubJwk] }));
      return;
    }
    if (req.url === '/.well-known/agent-card.json' || req.url === '/.well-known/agent.json') {
      if (mode === 'unsigned-with-jwks') { res.end(JSON.stringify(baseCard)); return; }
      if (mode === 'empty-sigs') { res.end(JSON.stringify({ ...baseCard, signatures: [] })); return; }
      if (mode === 'tampered-card') { res.end(JSON.stringify({ ...baseCard, version: '9.9.9', signatures: [validSig] })); return; }
      if (mode === 'forged-sig') {
        res.end(JSON.stringify({ ...baseCard, signatures: [{ ...validSig, signature: Buffer.alloc(64, 7).toString('base64url') }] }));
        return;
      }
      if (mode === 'wrong-kid') {
        const hdr = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'unknown-kid', typ: 'JOSE' })).toString('base64url');
        res.end(JSON.stringify({ ...baseCard, signatures: [{ protected: hdr, signature: validSig.signature }] }));
        return;
      }
      res.end(JSON.stringify({ ...baseCard, signatures: [validSig] }));
      return;
    }
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.end(JSON.stringify({ issuer: 'https://example.test', authorization_endpoint: 'https://example.test/auth', token_endpoint: 'https://example.test/token' }));
      return;
    }
    if (req.url === '/.well-known/oauth-protected-resource') {
      res.end(JSON.stringify({ resource: 'https://example.test/mcp', authorization_servers: ['https://example.test'] }));
      return;
    }
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const validReport = await verifyA2aEndpoints(baseUrl);
    assert.equal(validReport.ok, true);
    assert.equal(validReport.results[0].signatureVerified, true);

    const { stdout: jsonCli } = await execFileAsync(process.execPath, [path.join(ROOT, 'scripts/verify-a2a.mjs'), '--json', baseUrl], { encoding: 'utf8' });
    const parsedCli = JSON.parse(jsonCli);
    assert.equal(parsedCli.ok, true);

    for (const badMode of ['tampered-card', 'forged-sig', 'wrong-kid', 'empty-sigs', 'missing-jwks', 'empty-jwks', 'unsigned-with-jwks']) {
      mode = badMode;
      const badReport = await verifyA2aEndpoints(baseUrl);
      assert.equal(badReport.ok, false, `Expected failure for mode=${badMode}`);
    }

    await assert.rejects(() => verifyA2aEndpoints('https://169.254.169.254'), /SSRF_BLOCKED/);
    await assert.rejects(() => verifyA2aEndpoints('http://example.com'), /SSRF_BLOCKED/);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('P6-SCR-01 & P6-SCR-02: MCP args.repo is confined via realpath and BLOCKED_READ_DOC_RE blocks secret/db files', async (t) => {
  mkdirSync(TEMP_BASE, { recursive: true });
  const outsideRepo = mkdtempSync(path.join(TEMP_BASE, 'w23-outside-'));
  const allowRepo = mkdtempSync(path.join(TEMP_BASE, 'w23-allow-'));
  t.after(() => {
    rmSync(outsideRepo, { recursive: true, force: true, maxRetries: 3 });
    rmSync(allowRepo, { recursive: true, force: true, maxRetries: 3 });
  });

  writeFileSync(path.join(outsideRepo, 'secret.txt'), 'outside', 'utf8');
  mkdirSync(path.join(allowRepo, '.git'), { recursive: true });
  mkdirSync(path.join(allowRepo, '.ssh'), { recursive: true });
  writeFileSync(path.join(allowRepo, 'README.md'), 'Allowed readme\n', 'utf8');
  const blockedFiles = [
    '.dev.vars',
    '.dev.vars.local',
    '.npmrc',
    '.pypirc',
    '.netrc',
    '.ssh/config',
    'auth.json',
    'bridge.sqlite',
    'bridge.sqlite3',
    'bridge.sqlite-wal',
    'local.db',
    'vault.dpapi',
    '.env',
    '.env.production',
  ];
  for (const rel of blockedFiles) {
    writeFileSync(path.join(allowRepo, rel), 'sensitive-fixture\n', 'utf8');
  }

  // Try creating a symlink inside allowRepo pointing outside (if permitted on OS)
  let hasSymlink = false;
  try {
    symlinkSync(outsideRepo, path.join(allowRepo, 'escape-link'), 'junction');
    hasSymlink = true;
  } catch { /* non-fatal on restricted Windows accounts */ }

  // 1. Without BRIDGE_ALLOWED_REPOS, outsideRepo, .., C:\Windows, and symlink escapes must fail
  const baseRequests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo: outsideRepo, path: 'secret.txt' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo: '..', path: 'package.json' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo: 'C:\\Windows', path: 'win.ini' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo: ROOT, path: 'package.json', max_lines: 3 } } }),
    ...(hasSymlink ? [JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'live_sync_status', arguments: { repo: path.join(allowRepo, 'escape-link') } } })] : []),
  ].join('\n') + '\n';

  const cleanEnv = { ...process.env };
  delete cleanEnv.BRIDGE_ALLOWED_REPOS;
  const proc = spawnSync(process.execPath, [path.join(ROOT, 'scripts/agent-live-sync.mjs'), '--mcp'], {
    input: baseRequests, encoding: 'utf8', env: cleanEnv, shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const resps = proc.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l));
  assert.ok(resps[0].error, 'outside repo must be rejected');
  assert.ok(resps[1].error, '.. traversal repo must be rejected');
  assert.ok(resps[2].error, 'arbitrary drive path must be rejected');
  assert.ok(resps[3].result, 'DEFAULT_ROOT must be allowed');
  if (hasSymlink) assert.ok(resps[4].error, 'symlink/junction escape must be rejected');

  // 2. With allowRepo in BRIDGE_ALLOWED_REPOS, README.md passes while all BLOCKED_READ_DOC_RE files fail
  const docReqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo: allowRepo, path: 'README.md' } } }),
    ...blockedFiles.map((f, idx) => JSON.stringify({
      jsonrpc: '2.0',
      id: idx + 2,
      method: 'tools/call',
      params: { name: 'live_sync_read_doc', arguments: { repo: allowRepo, path: f } },
    })),
  ].join('\n') + '\n';
  const allowProc = spawnSync(process.execPath, [path.join(ROOT, 'scripts/agent-live-sync.mjs'), '--mcp'], {
    input: docReqs,
    encoding: 'utf8',
    env: { ...process.env, BRIDGE_ALLOWED_REPOS: allowRepo },
    shell: false,
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(allowProc.status, 0, allowProc.stderr);
  const docResps = allowProc.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l));
  assert.ok(docResps[0].result, 'README.md inside allowRepo must succeed');
  for (let i = 0; i < blockedFiles.length; i += 1) {
    assert.ok(docResps[i + 1].error, `Expected blocked file rejected: ${blockedFiles[i]}`);
  }
});

test('SURF-01: .gitleaks.toml uses condition = "AND" on all allowlist blocks and preserves gh[p]_ canary', () => {
  const toml = readFileSync(path.join(ROOT, '.gitleaks.toml'), 'utf8');
  const blocks = toml.split('[[allowlists]]').slice(1);
  assert.ok(blocks.length >= 3);
  for (const block of blocks) {
    assert.match(block, /^\s*condition\s*=\s*"AND"/m);
  }
  assert.match(toml, /gh\[p\]_1234567890abcdef1234567890abcdef1234/);
});

test('MOD-01 & MOD-02: NL reminders, /chem|/arxiv|/hn|/wiki fast-paths, and listClientPlans tenant fail-closed', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE client_plans (
      id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, title TEXT, task_prompt TEXT,
      cadence_minutes INTEGER, next_run_at INTEGER, status TEXT, last_run_at INTEGER,
      last_summary TEXT, created_at INTEGER, updated_at INTEGER
    );
  `);
  const sql = makeSqlShim(db);
  ensureRemindersSchema(sql);

  const replies = [];
  const sendReply = async (_env, _chatId, text) => {
    replies.push(text);
    return { ok: true, delivered: true };
  };
  const doState = { ctx: { storage: { sql } } };

  // MOD-01: ingress.mjs:1014 style call (no cmdPlane, top-level sendReply)
  const nlEn = await executeTelegramLifeCommand({
    text: '/remind in 15m check reactor pressure',
    env: {},
    doState,
    userId: 'u1',
    chatId: 'c1',
    arabic: false,
    isOwner: false,
    sendReply,
  });
  assert.equal(nlEn.handled, true);
  assert.equal(nlEn.delivered, true);
  assert.equal(listReminders(sql, { userId: 'u1', chatId: 'c1' }).length, 1);

  // Direct Arabic NL reminder without slash prefix
  const nlAr = await executeTelegramLifeCommand({
    text: 'ذكرني بعد ساعتين أشرب مية',
    env: {},
    doState,
    userId: 'u1',
    chatId: 'c1',
    arabic: true,
    isOwner: false,
    sendReply,
  });
  assert.equal(nlAr.handled, true);
  assert.equal(nlAr.delivered, true);
  assert.equal(listReminders(sql, { userId: 'u1', chatId: 'c1' }).length, 2);

  // Fast-path /chem, /arxiv, /hn, /wiki via optional lookup + graceful fallback
  const publicApis = {
    fetchChemCompound: async ({ query }) => ({ kind: 'chem', ok: true, name: query, formula: 'C9H8O4' }),
    fetchArxivPapers: async ({ query }) => ({ kind: 'arxiv', ok: true, items: [{ title: `Paper on ${query}`, url: 'https://arxiv.org/abs/2501.00001' }] }),
    fetchHackerNews: async () => ({ kind: 'hn', ok: true, items: [{ title: 'Top HN story', url: 'https://news.ycombinator.com/item?id=1' }] }),
    fetchWikipediaSummary: async ({ query }) => ({ kind: 'wiki', ok: true, title: query, summary: 'Distillation separates mixtures.' }),
  };
  for (const [cmd, expectRe] of [
    ['/chem aspirin', /C9H8O4/],
    ['/arxiv catalysis', /Paper on catalysis/],
    ['/hn', /Top HN story/],
    ['/wiki Distillation', /Distillation separates mixtures/],
  ]) {
    const r = await executeTelegramLifeCommand({
      text: cmd,
      env: {},
      doState,
      userId: 'u1',
      chatId: 'c1',
      sendReply,
      deps: { publicApis },
    });
    assert.equal(r.handled, true, cmd);
    assert.equal(r.delivered, true, cmd);
    assert.match(r.text, expectRe, cmd);
  }

  // Missing W23-D helper degrades gracefully without throwing
  const preMerge = await executeTelegramLifeCommand({
    text: '/chem caffeine',
    env: {},
    doState,
    userId: 'u1',
    chatId: 'c1',
    sendReply,
  });
  assert.equal(preMerge.handled, true);
  assert.equal(preMerge.delivered, true);

  // MOD-02: listClientPlans fails closed whenever user_id or chat_id is blank/missing
  const now = Date.now();
  db.prepare('INSERT INTO client_plans VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('p-u1', 'u1', 'c1', 'U1 Plan', 'Prompt', 60, now + 60_000, 'active', null, null, now, now);
  db.prepare('INSERT INTO client_plans VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('p-u2', 'u2', 'c2', 'U2 Plan', 'Prompt', 60, now + 60_000, 'active', null, null, now, now);

  assert.deepEqual(listClientPlans(sql, '', 'c1'), []);
  assert.deepEqual(listClientPlans(sql, 'u1', ''), []);
  assert.deepEqual(listClientPlans(sql, null, null), []);
  assert.deepEqual(listClientPlans(sql, { user_id: '   ', chat_id: 'c1' }), []);
  assert.deepEqual(listClientPlans(sql, {}), []);

  const u1Plans = listClientPlans(sql, 'u1', 'c1');
  assert.equal(u1Plans.length, 1);
  assert.equal(u1Plans[0].id, 'p-u1');

  const emptyCmd = await handleTelegramPlansAndStudyCommand({
    text: '/plans',
    doState: { listClientPlans: () => [{ id: 'leak', user_id: 'u2', chat_id: 'c2', title: 'Leak', status: 'active' }] },
    userId: '',
    chatId: 'c1',
    sendReply,
  });
  assert.equal(emptyCmd.count, 0);

  db.close();
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lintSkillsDirectory, parseSkillFrontmatter } from '../scripts/bridge-doctor.mjs';
import {
  DEFAULT_LOCK_TTL_MS,
  classifyFreeLlmApiHealth,
  inspectActiveLocks,
  isActiveLockStale,
  runSelfHeal,
} from '../scripts/lib/self-heal-controller.mjs';
import {
  collectLocalMaintenanceChecks,
  pruneStaleActiveLocks,
  restartFreeLlmApi,
  writeAtomicReport,
} from '../scripts/self-heal.mjs';

test('parseSkillFrontmatter parses inline, quoted, and folded YAML frontmatter cleanly', () => {
  const folded = parseSkillFrontmatter([
    '---',
    'name: demo-skill',
    'description: >',
    '  First line of summary',
    '  second line of summary.',
    '---',
    '# Body',
    'Hello',
  ].join('\n'));
  assert.equal(folded.hasFrontmatter, true);
  assert.equal(folded.name, 'demo-skill');
  assert.equal(folded.description, 'First line of summary second line of summary.');

  const missing = parseSkillFrontmatter('# No frontmatter\nJust body');
  assert.equal(missing.hasFrontmatter, false);
  assert.equal(missing.name, '');
  assert.equal(missing.description, '');
});

test('lintSkillsDirectory handles missing dir, body-line warnings, and frontmatter errors', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'skills-lint-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const absent = await lintSkillsDirectory(path.join(tmp, 'does-not-exist'));
  assert.equal(absent.exists, false);
  assert.equal(absent.ok, true);
  assert.equal(absent.total, 0);

  const skillsRoot = path.join(tmp, 'skills');
  await mkdir(path.join(skillsRoot, 'alpha-good'), { recursive: true });
  await writeFile(path.join(skillsRoot, 'alpha-good', 'SKILL.md'), '---\nname: alpha-good\ndescription: Concise helper skill.\n---\nLine 1\nLine 2\n');

  await mkdir(path.join(skillsRoot, 'beta-long-body'), { recursive: true });
  const longBody = Array.from({ length: 205 }, (_, i) => `Line ${i + 1}`).join('\n');
  await writeFile(path.join(skillsRoot, 'beta-long-body', 'SKILL.md'), `---\nname: beta-long-body\ndescription: "Long body warning only."\n---\n${longBody}\n`);

  await mkdir(path.join(skillsRoot, 'gamma-bad-desc'), { recursive: true });
  await writeFile(path.join(skillsRoot, 'gamma-bad-desc', 'SKILL.md'), `---\nname: gamma-bad-desc\ndescription: ${'x'.repeat(605)}\n---\nShort body\n`);

  const report = await lintSkillsDirectory(skillsRoot);
  assert.equal(report.exists, true);
  assert.equal(report.total, 3);
  assert.equal(report.passed, 2);
  assert.equal(report.warnings, 1);
  assert.equal(report.errors, 1);
  assert.equal(report.ok, false);

  const [alpha, beta, gamma] = report.items;
  assert.equal(alpha.status, 'ok');
  assert.equal(beta.status, 'warn');
  assert.equal(beta.bodyLines, 205);
  assert.match(beta.warnings[0], /body_exceeds_max_lines/);
  assert.equal(gamma.status, 'error');
  assert.match(gamma.errors[0], /description_too_long/);
});

test('bridge-doctor --skills --json reports repo skills telemetry without failing on >200-line warnings', () => {
  const proc = spawnSync(process.execPath, ['scripts/bridge-doctor.mjs', '--skills', '--json'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.mode, 'skills');
  assert.equal(parsed.skills.exists, true);
  assert.equal(parsed.skills.errors, 0);
  assert.ok(parsed.skills.total >= 1);
  assert.ok(Array.isArray(parsed.skills.items));
});

test('isActiveLockStale and inspectActiveLocks expire only entries past expiresAt and older than TTL', () => {
  const nowMs = Date.parse('2026-12-11T05:00:00.000Z');
  const ttlMs = DEFAULT_LOCK_TTL_MS;

  assert.equal(isActiveLockStale({
    owner: 'codex',
    created_at: new Date(nowMs - ttlMs - 60_000).toISOString(),
    expires_at: new Date(nowMs + 60_000).toISOString(),
  }, { nowMs, ttlMs }), false);

  assert.equal(isActiveLockStale({
    owner: 'dsh',
    created_at: new Date(nowMs - 10_000).toISOString(),
    expiresAt: new Date(nowMs - 1_000).toISOString(),
  }, { nowMs, ttlMs }), false);

  assert.equal(isActiveLockStale({
    owner: 'antigravity',
    created_at: new Date(nowMs - ttlMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs - 60_000).toISOString(),
  }, { nowMs, ttlMs }), true);

  assert.equal(isActiveLockStale({
    owner: 'goose',
    expiresAt: new Date(nowMs - 5_000).toISOString(),
  }, { nowMs, ttlMs }), true);

  assert.equal(isActiveLockStale({ owner: 'unknown' }, { nowMs, ttlMs }), false);

  const corrupt = inspectActiveLocks('{not-json', { nowMs, ttlMs });
  assert.equal(corrupt.valid, false);
  assert.equal(corrupt.error, 'corrupt_active_locks_json');
});

test('self-heal check leaves stale ACTIVE_LOCKS.json untouched while repair prunes idempotently', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'self-heal-locks-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const skillsDir = path.join(tmp, 'skills');
  await mkdir(path.join(skillsDir, 'warn-skill'), { recursive: true });
  await writeFile(
    path.join(skillsDir, 'warn-skill', 'SKILL.md'),
    `---\nname: warn-skill\ndescription: Valid concise summary.\n---\n${Array.from({ length: 210 }, () => 'line').join('\n')}\n`,
  );

  const nowMs = Date.parse('2026-12-11T05:00:00.000Z');
  const locksPath = path.join(tmp, 'ACTIVE_LOCKS.json');
  const initialPayload = {
    updated_at: '2026-12-11T04:00:00.000Z',
    locks: [
      {
        owner: 'codex',
        target: 'src/worker.mjs',
        created_at: new Date(nowMs - 5 * 60_000).toISOString(),
        expires_at: new Date(nowMs + 25 * 60_000).toISOString(),
      },
      {
        owner: 'dsh',
        target: 'scripts/old.mjs',
        created_at: new Date(nowMs - 45 * 60_000).toISOString(),
        expiresAt: new Date(nowMs - 15 * 60_000).toISOString(),
      },
    ],
  };
  await writeFile(locksPath, `${JSON.stringify(initialPayload, null, 2)}\n`);

  const probe = () => collectLocalMaintenanceChecks({
    skillsDir,
    locksPath,
    nowMs,
    checkFreeLlmApi: false,
  }).then(res => ({ ok: res.failures.length === 0, ...res }));

  const checkOnly = await runSelfHeal({
    mode: 'check',
    probe,
    repairs: { stale_active_locks: () => pruneStaleActiveLocks({ locksPath, nowMs }) },
  });
  assert.equal(checkOnly.status, 'needs_action');
  assert.equal(checkOnly.failures[0].id, 'stale_active_locks');
  assert.equal(checkOnly.warnings.length, 1);
  assert.equal(JSON.parse(await readFile(locksPath, 'utf8')).locks.length, 2);

  const repaired = await runSelfHeal({
    mode: 'repair',
    probe,
    repairs: { stale_active_locks: () => pruneStaleActiveLocks({ locksPath, nowMs }) },
  });
  assert.equal(repaired.status, 'repaired');
  assert.equal(repaired.failures.length, 0);
  assert.equal(repaired.actions.length, 1);
  assert.equal(repaired.actions[0].id, 'stale_active_locks');
  assert.equal(repaired.actions[0].ok, true);

  const afterRepair = JSON.parse(await readFile(locksPath, 'utf8'));
  assert.equal(afterRepair.locks.length, 1);
  assert.equal(afterRepair.locks[0].owner, 'codex');

  const secondPass = await pruneStaleActiveLocks({ locksPath, nowMs });
  assert.equal(secondPass.ok, true);
  assert.equal(secondPass.pruned, 0);
  assert.equal(secondPass.changed, false);
});

test('FreeLLMAPI loopback check and gated detached restart use mocks without spawning daemons', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'self-heal-freellmapi-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const fakeScript = path.join(tmp, 'start-freellmapi-dpapi.ps1');
  await writeFile(fakeScript, '# mock script\n');
  const skillsDir = path.join(tmp, 'empty-skills');
  const locksPath = path.join(tmp, 'missing-locks.json');

  assert.equal(classifyFreeLlmApiHealth({ healthy: true }), null);
  assert.equal(classifyFreeLlmApiHealth({ healthy: false, scriptExists: false, canRestart: true }).repairable, false);
  assert.equal(classifyFreeLlmApiHealth({ healthy: false, scriptExists: true, canRestart: true }).repairable, true);

  const gated = await restartFreeLlmApi({
    scriptPath: fakeScript,
    allowRestart: false,
    platform: 'win32',
    runPowershellFile: () => { assert.fail('must not invoke powershell when gated off'); },
  });
  assert.deepEqual(gated, { ok: false, reason: 'restart_disabled_in_env' });

  let running = false;
  let spawnedArgs = null;
  const fetchImpl = async () => {
    if (!running) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    return { ok: true, status: 200 };
  };

  const result = await runSelfHeal({
    mode: 'repair',
    probe: () => collectLocalMaintenanceChecks({
      skillsDir,
      locksPath,
      checkFreeLlmApi: true,
      fetchImpl,
      freeLlmApiScriptPath: fakeScript,
      allowFreeLlmApiRestart: true,
      platform: 'win32',
    }).then(res => ({ ok: res.failures.length === 0, ...res })),
    repairs: {
      freellmapi_stopped: () => restartFreeLlmApi({
        scriptPath: fakeScript,
        allowRestart: true,
        platform: 'win32',
        fetchImpl,
        runPowershellFile: script => {
          spawnedArgs = script;
          running = true;
          return { ok: true };
        },
      }),
    },
  });

  assert.equal(result.status, 'repaired');
  assert.equal(spawnedArgs, fakeScript);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].id, 'freellmapi_stopped');
  assert.equal(result.actions[0].ok, true);
  assert.equal(result.data.freellmapi.ok, true);
  assert.equal(result.data.freellmapi.status, 200);
});

test('nested self-heal skips recursive tests and preserves the outer latest report', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'self-heal-nested-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const reportPath = path.join(tmp, 'latest.json');
  const outerReport = { session: 'outer' };
  await writeAtomicReport(reportPath, outerReport);

  const script = `
    import assert from 'node:assert/strict';
    import { runSelfHealCommand } from ${JSON.stringify(new URL('../scripts/self-heal.mjs', import.meta.url).href)};
    const spawned = [];
    process.env.AI_BRIDGE_WORKSPACE = ${JSON.stringify(tmp)};
    process.env.BRIDGE_SELF_HEAL_DEPTH = '1';
    const result = await runSelfHealCommand({ mode: 'check', ci: true });
    assert.equal(result.data.tests_skipped_nested, true);
    console.log(JSON.stringify({ skipped: result.data.tests_skipped_nested, spawned }));
  `;
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: { ...process.env, AI_BRIDGE_WORKSPACE: tmp, BRIDGE_SELF_HEAL_DEPTH: '1' },
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  assert.match(proc.stdout, /"skipped":true/);
  assert.deepEqual(JSON.parse(await readFile(reportPath, 'utf8')), outerReport);
});

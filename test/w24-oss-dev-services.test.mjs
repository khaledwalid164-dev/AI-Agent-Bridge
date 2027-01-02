// W24 OSS Developer Services tests:
//   - src/handoff-lint.mjs (KV cache stability, token bloat, secret hygiene, contract cues, O(n) perf, CLI)
//   - src/cost-estimator.mjs (Workers Free + DO SQLite quotas, bottlenecks, packed flags JSON, CLI)
//   - templates/ai-agent-handoff-guard.yml & templates/AGENTS.starter.md
//   - README.md (0 Arabic chars, Eslah/strong-gaufre removed, 3 new services + ecosystem intact)
//   - docs/index.html (Eslah/strong-gaufre removed, Tools #5 & #6, valid inline JS)

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { estimateFreeTierQuota } from '../src/cost-estimator.mjs';
import { lintHandoffPrompt } from '../src/handoff-lint.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('W24 lintHandoffPrompt: clean AGENTS.starter.md scores high with zero errors or warnings', () => {
  const starter = read('templates/AGENTS.starter.md');
  const report = lintHandoffPrompt(starter);
  assert.equal(report.ok, true);
  assert.equal(report.score, 100);
  assert.equal(report.findings.length, 0);
  assert.ok(report.approxTokens > 0 && report.approxTokens < 2000);
});

test('W24 lintHandoffPrompt: flags volatile timestamp, UUID, and header in first 35%, passes when moved to tail', () => {
  const body = '\n'.repeat(10) + 'Static engineering rules. Scope: edit only target files. Stop when blocked. Verify with node --test.\n'.repeat(10);
  const volatilePrefix = [
    'Current time: 2026-12-26T10:30:00Z',
    'Session ID: 11111111-2222-3333-4444-555555555555',
    body,
  ].join('\n');
  const badReport = lintHandoffPrompt(volatilePrefix);
  assert.equal(badReport.ok, true);
  assert.ok(badReport.score < 100);
  const ids = badReport.findings.map((f) => f.id);
  assert.ok(ids.includes('volatile-prefix-header'));
  assert.ok(ids.includes('volatile-prefix-timestamp'));
  assert.ok(ids.includes('volatile-prefix-uuid'));

  const volatileTail = [
    body,
    'Current time: 2026-12-26T10:30:00Z',
    'Session ID: 11111111-2222-3333-4444-555555555555',
  ].join('\n');
  const goodReport = lintHandoffPrompt(volatileTail);
  assert.equal(goodReport.ok, true);
  assert.equal(goodReport.findings.filter((f) => f.id.startsWith('volatile-prefix-')).length, 0);
});

test('W24 lintHandoffPrompt: token bloat thresholds (2000 info, 4000 warn, 8000 error)', () => {
  const rInfo = lintHandoffPrompt('Scope stop verify. ' + 'x'.repeat(2100 * 4));
  assert.ok(rInfo.findings.some((f) => f.id === 'token-bloat-info' && f.severity === 'info'));
  assert.equal(rInfo.ok, true);

  const rWarn = lintHandoffPrompt('Scope stop verify. ' + 'x'.repeat(4100 * 4));
  assert.ok(rWarn.findings.some((f) => f.id === 'token-bloat-warn' && f.severity === 'warn'));
  assert.equal(rWarn.ok, true);

  const rErr = lintHandoffPrompt('Scope stop verify. ' + 'x'.repeat(8100 * 4));
  assert.ok(rErr.findings.some((f) => f.id === 'token-bloat-error' && f.severity === 'error'));
  assert.equal(rErr.ok, false);
});

test('W24 lintHandoffPrompt: catches constructed fake secret prefix without echoing literal value', () => {
  const fakeKey = ['sk', '-'].join('') + 'a'.repeat(24);
  const report = lintHandoffPrompt(`Scope: test. Stop when blocked. Verify: npm test.\nToken: ${fakeKey}\n`);
  assert.equal(report.ok, false);
  const finding = report.findings.find((f) => f.id === 'secret-literal-detected' && f.severity === 'error');
  assert.ok(finding, 'expected secret-literal-detected error');
  assert.equal(finding.line, 2);
  assert.equal(finding.message.includes(fakeKey), false, 'finding must never echo the matched secret');
});

test('W24 lintHandoffPrompt: linear O(n) performance on 200KB input', () => {
  const large = ('Static rule line with no secrets or timestamps. Scope stop verify.\n').repeat(3200);
  assert.ok(large.length >= 200_000);
  const t0 = performance.now();
  const report = lintHandoffPrompt(large);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 250, `expected <250ms on 200KB input, got ${elapsed.toFixed(1)}ms`);
  assert.equal(report.ok, false, '200KB prompt exceeds 8000 tokens');
});

test('W24 handoff-lint CLI: --stdin --json exits 0 on clean starter and 1 on error', async () => {
  const script = path.join(ROOT, 'src/handoff-lint.mjs');
  const starter = read('templates/AGENTS.starter.md');
  const okRun = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script, '--stdin', '--json'], (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
    child.stdin.end(starter);
  });
  const okJson = JSON.parse(okRun);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.score, 100);

  const fakeKey = ['gh', 'p_'].join('') + 'z'.repeat(24);
  const exitCode = await new Promise((resolve) => {
    const child = execFile(process.execPath, [script, '--stdin', '--json'], (err) => {
      resolve(err ? err.code : 0);
    });
    child.stdin.end(`secret=${fakeKey}`);
  });
  assert.equal(exitCode, 1);
});

test('W24 estimateFreeTierQuota: small workload fits $0, heavy workload flags exact bottlenecks, valid JSON snippet', () => {
  const small = estimateFreeTierQuota({
    dailyUsers: 50,
    msgsPerUser: 10,
    toolCallsPerMsg: 2,
    mediaMsgsPerUser: 1,
    featureFlagsCount: 20,
  });
  assert.equal(small.fitsFreeTier, true);
  assert.equal(small.bindingLimit, 64);
  assert.equal(small.bindingUsed, 40);
  assert.deepEqual(small.bottlenecks, []);
  const smallFlags = JSON.parse(small.featureFlagsSnippet);
  assert.equal(Object.keys(smallFlags).length, 20);

  const heavy = estimateFreeTierQuota({
    dailyUsers: 500,
    msgsPerUser: 40,
    toolCallsPerMsg: 5,
    mediaMsgsPerUser: 3,
    featureFlagsCount: 55,
  });
  assert.equal(heavy.fitsFreeTier, false);
  const joined = heavy.bottlenecks.join(' | ');
  assert.match(joined, /rowsWritten/);
  assert.match(joined, /neurons/);
  assert.match(joined, /bindings/);
  const heavyFlags = JSON.parse(heavy.featureFlagsSnippet);
  assert.equal(typeof heavyFlags, 'object');

  // Safe clamping on negative/invalid inputs
  const clamped = estimateFreeTierQuota({ dailyUsers: -10, msgsPerUser: 'bad', toolCallsPerMsg: 999 });
  assert.equal(clamped.input.dailyUsers, 0);
  assert.equal(clamped.input.msgsPerUser, 10);
  assert.equal(clamped.input.toolCallsPerMsg, 50);
});

test('W24 cost-estimator CLI: --users 50 --msgs 10 --tools 2 --json', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(ROOT, 'src/cost-estimator.mjs'), '--users', '50', '--msgs', '10', '--tools', '2', '--json'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.fitsFreeTier, true);
  assert.equal(parsed.bindingLimit, 64);
  assert.equal(parsed.input.dailyUsers, 50);
});

test('W24 templates, README.md, and docs/index.html: Eslah removed, 3 new services shipped, valid JS', async () => {
  const guardYml = read('templates/ai-agent-handoff-guard.yml');
  assert.match(guardYml, /contents:\s*read/);
  assert.match(guardYml, /src\/handoff-lint\.mjs/);
  assert.match(guardYml, /persist-credentials:\s*false/);
  assert.match(guardYml, /actions\/checkout@[0-9a-f]{40}/);
  assert.match(guardYml, /actions\/setup-node@[0-9a-f]{40}/);

  const readme = read('README.md');
  assert.equal(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(readme), false);
  assert.equal(/strong-gaufre-71f801|Eslah/i.test(readme), false, 'README.md must not reference Eslah or strong-gaufre-71f801');
  for (const term of [
    'src/handoff-lint.mjs',
    'src/cost-estimator.mjs',
    'templates/ai-agent-handoff-guard.yml',
    'templates/AGENTS.starter.md',
    'BloomDay',
    'v12.6.1',
    'codeforces-2291-solver',
    'bridge-rs',
    'chemeng-core-mcp',
  ]) {
    assert.ok(readme.includes(term), `README.md missing ${term}`);
  }

  const html = read('docs/index.html');
  assert.equal(/strong-gaufre-71f801|إصلاح/.test(html), false, 'docs/index.html must not reference إصلاح or strong-gaufre-71f801');
  for (const id of ['wbLintCard', 'wbLintBtn', 'wbQuotaCard', 'wbQuotaBtn', 'ai-agent-handoff-guard.yml', 'AGENTS.starter.md']) {
    assert.ok(html.includes(id), `docs/index.html missing ${id}`);
  }

  // Extract inline <script> and verify syntax via node --check
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'docs/index.html missing inline <script>');
  const scriptSrc = m[1];
  await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--input-type=module', '--check'], (err, _out, stderr) => {
      if (err) reject(new Error(`docs/index.html inline script syntax error: ${stderr || err.message}`));
      else resolve();
    });
    child.stdin.end(scriptSrc);
  });
});

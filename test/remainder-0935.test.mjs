// Remainder wave 2026-12-14 proof tests: C25, C20, G25, C29, C30,
// G27, C15 (reporting). Each test pins the exact verified gap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { approvalFingerprintInput, approvalScopeCardLines, approvalScopeIsValid, approvalScopeRecord } from '../src/approval-fingerprint.mjs';
import { createQuotaMeter } from '../src/metering.mjs';
import { isExplicitMemoryPreference, rankMemoryNotes } from '../src/personalization.mjs';
import { buildEnrichedCloudMessages } from '../src/cloud-executor.mjs';
import { fetchOpenAlexContext } from '../src/llm-mesh.mjs';
import { dualConsensusStatus, independenceGroupCount } from '../src/dual-consensus.mjs';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('C25: Node floor unified at >=24 across install docs, package, lockfile root', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(pkg.engines.node, '>=24');
  assert.equal(lock.packages[''].engines.node, pkg.engines.node);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  for (const doc of ['INSTALL.md', 'DEPLOYMENT.md', 'docs/GETTING-STARTED.md']) {
    assert.match(read(doc), /Node\.js 24/, doc);
    assert.doesNotMatch(read(doc), /Node\.js 22/, doc);
  }
});

test('C20: fingerprint binds executor/destination/cost/write scope; card from same record', () => {
  const base = { jobKey: 'j1', action: 'builder-reviewer', task: 'patch', targetAgent: 'codex', replyTarget: 'telegram:1' };
  const a = approvalScopeRecord(base);
  assert.equal(a.max_cost_usd, '0');
  for (const change of [
    { targetAgent: 'gemini' }, { replyTarget: 'slack:C1' }, { fallback: true },
    { maxCostUsd: 5 }, { writeScope: ['src/'] }, { dataSources: ['notion'] }, { durationSeconds: 600 },
  ]) {
    assert.notEqual(approvalFingerprintInput(approvalScopeRecord({ ...base, ...change })),
      approvalFingerprintInput(a), JSON.stringify(change));
  }
  // List order does not change scope; invalid cost is unapprovable.
  assert.equal(approvalFingerprintInput(approvalScopeRecord({ ...base, writeScope: ['b', 'a'] })),
    approvalFingerprintInput(approvalScopeRecord({ ...base, writeScope: 'a,b' })));
  assert.equal(approvalScopeIsValid(approvalScopeRecord({ ...base, maxCostUsd: -1 })), false);
  assert.equal(approvalScopeIsValid(approvalScopeRecord({ ...base, maxCostUsd: 'x' })), false);
  const card = approvalScopeCardLines(a).join('\n');
  assert.match(card, /Executor: codex/);
  assert.match(card, /Reply destination: telegram:1/);
  assert.match(card, /Max cost USD: 0/);
});

test('G25: metering snapshot labels windows and unscoped honestly', async () => {
  const meter = createQuotaMeter({ now: () => Date.UTC(2026, 11, 14, 10) });
  const exec = meter.wrapExec(() => ({ rowsRead: 3, rowsWritten: 1, toArray: () => [] }));
  exec('SELECT * FROM jobs').toArray();
  meter.withScope('claim path!', () => exec('UPDATE jobs SET status=?', 'x'));
  await new Promise(r => setImmediate(r));
  const snap = meter.snapshot();
  assert.equal(snap.by_scope_window, 'since_boot');
  assert.equal(snap.by_label_window, 'since_boot');
  assert.equal(snap.totals_utc_today_window, 'utc_day:2026-12-14');
  assert.equal(snap.resets_on_eviction, true);
  assert.equal(snap.unscoped.queries, 1);
  assert.ok(snap.by_scope.claim_path_, 'scope name sanitized');
});

test('C29: Arabic preference trigger stores, bare أنا does not; ranking is task-aware', () => {
  assert.equal(isExplicitMemoryPreference('أفضل الردود المختصرة'), true);
  assert.equal(isExplicitMemoryPreference('افتكر إن هدفي أتعلم كيمياء'), true);
  assert.equal(isExplicitMemoryPreference('اسمي خالد وناديني كده'), true);
  assert.equal(isExplicitMemoryPreference('أنا تعبان النهاردة'), false);
  assert.equal(isExplicitMemoryPreference('I prefer concise replies'), true);
  const notes = [
    { content: 'likes football matches', created_at: 300, is_verified: 0, confidence_score: 0.9 },
    { content: 'chemical reactor design notes', created_at: 100, is_verified: 0, confidence_score: 0.5 },
    { content: 'reactor pressure correction: use bar', created_at: 200, is_verified: 0, confidence_score: 0.5 },
  ];
  const ranked = rankMemoryNotes(notes, 'reactor pressure question', 2);
  assert.match(ranked[0].content, /correction/);
  assert.match(ranked[1].content, /chemical reactor/);
});

test('C30: research refs labelled candidate/unverified; Arabic research gate fetches', async () => {
  const msgs = await buildEnrichedCloudMessages(
    { task: 'summarize', userContext: { openalex_research: '- [Study A] (2024)' } }, { env: {} });
  assert.match(msgs.at(-1).content, /Candidate research references \(unverified/);
  assert.doesNotMatch(msgs.at(-1).content, /Verified research references/);
  let fetched = false;
  const out = await fetchOpenAlexContext({
    query: 'ابحث عن مصادر ودراسات عن المفاعلات',
    env: { OPENALEX_API_KEY: 'test-key' },
    fetchImpl: async () => { fetched = true;
      return Response.json({ results: [{ title: 'Reactor study', publication_year: 2024, doi: '10.1000/xyz' }] }); },
  });
  assert.equal(fetched, true);
  assert.match(out, /Reactor study/);
});

test('G27: every skill dir name == frontmatter name == INDEX entry', () => {
  const index = read('.agents/skills/INDEX.md');
  const dirs = readdirSync(new URL('../.agents/skills/', import.meta.url), { withFileTypes: true })
    .filter(d => d.isDirectory()).map(d => d.name);
  assert.ok(dirs.length >= 10);
  for (const dir of dirs) {
    const skill = read(`.agents/skills/${dir}/SKILL.md`);
    assert.equal(skill.match(/^name:\s*(.+)$/m)?.[1]?.trim(), dir, dir);
    assert.ok(index.includes(`- ${dir} — .agents/skills/${dir}/SKILL.md`), `index ${dir}`);
  }
});

test('C15: independence groups counted, quad is 3 groups not 4 minds', () => {
  assert.equal(independenceGroupCount(['muse', 'instinct', 'dot', 'chatgpt']), 3);
  assert.equal(independenceGroupCount(['dot', 'chatgpt']), 1);
  assert.equal(dualConsensusStatus({}).participant_independence_groups, 0);
});

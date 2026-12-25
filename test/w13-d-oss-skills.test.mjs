// Wave 13 Slice D verification:
//   1. All 8 MIT skills exist under skills/*/SKILL.md with valid YAML frontmatter
//      (name, description, license: MIT), <100-token frontmatter, body <150 lines.
//   2. README.md, README.ar.md, and docs/TROUBLESHOOTING-AND-QUOTA.md exist, link to
//      each other, contain required positioning/demo/quota/capacity content, and carry
//      zero personal emails or secret patterns.
//   3. docs/TROUBLESHOOTING-AND-QUOTA.md documents the $0 capacity model, degradation
//      ladder, troubleshooting matrix, multi-agent cookbook, and FIX-17 separation.
//   4. skills/README.md catalogs all 8 skills and READMEs link every skill file.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const REPO_ROOT = join(import.meta.dirname, '..');

const SKILL_NAMES = [
  'durable-bridge-orchestrator',
  'zero-cost-llm-mesh',
  'cloudflare-do-quota-guard',
  'chemeng-physics-verifier',
  'safe-agent-sandbox',
  'public-life-assistant-apis',
  'offline-sync-outbox',
  'telegram-reliable-bot',
];

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const SECRET_RE = /\b(?:AIza[0-9A-Za-z\-_]{35}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[0-9A-Za-z\-]{20,}|ntn_[A-Za-z0-9]{20,})\b/;
const PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const WINDOWS_USER_PATH_RE = /C:\\Users\\/i;

function read(rel) {
  const abs = join(REPO_ROOT, rel);
  assert.equal(existsSync(abs), true, `missing required file: ${rel}`);
  return readFileSync(abs, 'utf8');
}

function assertCleanText(content, label) {
  // Generic email check (excluding common placeholder forms without a real TLD match)
  assert.equal(EMAIL_RE.test(content), false, `unexpected email address in ${label}`);
  assert.equal(SECRET_RE.test(content), false, `secret-like token pattern in ${label}`);
  assert.equal(PRIVATE_KEY_RE.test(content), false, `private key marker in ${label}`);
  assert.equal(WINDOWS_USER_PATH_RE.test(content), false, `Windows user profile path in ${label}`);
  assert.equal(/\b3\.3\.0\b/.test(content), false, `stale 3.3.0 version mention in ${label}`);
}

function parseFrontmatter(content, label) {
  const normalized = content.replace(/\r\n/g, '\n');
  assert.ok(normalized.startsWith('---\n'), `${label} must start with YAML frontmatter delimiter`);
  const end = normalized.indexOf('\n---\n', 4);
  assert.ok(end > 4, `${label} must close YAML frontmatter with ---`);
  return {
    frontmatter: normalized.slice(4, end),
    body: normalized.slice(end + 5),
  };
}

test('all 8 skills exist with valid frontmatter, MIT license, and body < 150 lines', () => {
  assert.equal(SKILL_NAMES.length, 8);

  for (const name of SKILL_NAMES) {
    const rel = `skills/${name}/SKILL.md`;
    const content = read(rel);
    const { frontmatter, body } = parseFrontmatter(content, rel);

    const nameMatch = frontmatter.match(/^name:\s*(.+?)\s*$/m);
    assert.ok(nameMatch, `${rel} missing frontmatter name`);
    assert.equal(nameMatch[1].replace(/^["']|["']$/g, ''), name, `${rel} frontmatter name mismatch`);

    const descMatch = frontmatter.match(/^description:\s*(.+?)\s*$/m);
    assert.ok(descMatch, `${rel} missing frontmatter description`);
    const description = descMatch[1].replace(/^["']|["']$/g, '');
    assert.ok(description.length >= 20, `${rel} description too short`);

    assert.match(frontmatter, /^license:\s*MIT\s*$/m, `${rel} must declare license: MIT`);

    const frontmatterTokens = frontmatter.trim().split(/\s+/).length;
    assert.ok(frontmatterTokens < 100, `${rel} frontmatter is ${frontmatterTokens} tokens (must be <100)`);

    const bodyLines = body.replace(/\n+$/, '').split('\n').length;
    assert.ok(bodyLines < 150, `${rel} body is ${bodyLines} lines (must be <150)`);

    assertCleanText(content, rel);
    assert.ok(body.includes('# '), `${rel} body missing markdown title`);
    assert.ok(body.includes('## Do NOT'), `${rel} missing explicit Do NOT constraints`);
    assert.ok(body.includes('## Explore -> Act -> Verify') || body.includes('Explore -> Act -> Verify'), `${rel} missing verification workflow`);
  }
});

test('README.md, README.ar.md, and docs/TROUBLESHOOTING-AND-QUOTA.md exist and link to each other', () => {
  const readme = read('README.md');
  const readmeAr = read('README.ar.md');
  const trouble = read('docs/TROUBLESHOOTING-AND-QUOTA.md');

  // Pairwise links among the three docs
  assert.ok(readme.includes('README.ar.md'), 'README.md must link to README.ar.md');
  assert.ok(readme.includes('docs/TROUBLESHOOTING-AND-QUOTA.md'), 'README.md must link to docs/TROUBLESHOOTING-AND-QUOTA.md');
  assert.ok(readme.includes('SECURITY.md'), 'README.md must link to SECURITY.md');
  assert.ok(readme.includes('docs/SELF-HOSTING.md'), 'README.md must link to docs/SELF-HOSTING.md');

  assert.ok(readmeAr.includes('README.md'), 'README.ar.md must link to README.md');
  assert.ok(readmeAr.includes('docs/TROUBLESHOOTING-AND-QUOTA.md'), 'README.ar.md must link to docs/TROUBLESHOOTING-AND-QUOTA.md');
  assert.ok(readmeAr.includes('SECURITY.md'), 'README.ar.md must link to SECURITY.md');
  assert.ok(readmeAr.includes('docs/SELF-HOSTING.md'), 'README.ar.md must link to docs/SELF-HOSTING.md');

  assert.ok(trouble.includes('../README.md'), 'TROUBLESHOOTING doc must link back to README.md');
  assert.ok(trouble.includes('../README.ar.md'), 'TROUBLESHOOTING doc must link back to README.ar.md');
  assert.ok(trouble.includes('SECURITY.md'), 'TROUBLESHOOTING doc must link to SECURITY.md');
  assert.ok(trouble.includes('SELF-HOSTING.md'), 'TROUBLESHOOTING doc must link to SELF-HOSTING.md');

  for (const [label, content] of [['README.md', readme], ['README.ar.md', readmeAr], ['docs/TROUBLESHOOTING-AND-QUOTA.md', trouble]]) {
    assertCleanText(content, label);
    assert.ok(content.includes('Hand off a task'), `${label} missing positioning phrase "Hand off a task"`);
    assert.ok(content.includes('demo.mjs'), `${label} missing demo.mjs reference`);
    assert.ok(content.includes('5M'), `${label} missing 5M rowsRead quota reference`);
    assert.ok(content.includes('100k'), `${label} missing 100k rowsWritten quota reference`);
    for (const scale of ['10', '100', '1,000', '10,000']) {
      assert.ok(content.includes(scale), `${label} missing capacity tier ${scale}`);
    }
  }
});

test('README.md has required sections, positioning, 8 skills, Telegram features, compatibility, and quota links', () => {
  const readme = read('README.md');

  assert.ok(
    readme.includes('Hand off a task between AI tools. Go offline. Catch up in order.'),
    'README.md missing exact headline positioning',
  );
  for (const heading of [
    '60-Second Zero-Key Local Demo',
    '8 Reusable MIT Agent Skills',
    'Telegram Control Center & 21-Language Super-Assistant',
    'Compatibility Matrix',
    'Privacy, Retention & Safe Degradation',
  ]) {
    assert.ok(readme.includes(heading), `README.md missing heading: ${heading}`);
  }

  assert.ok(readme.includes('node examples/demo.mjs'), 'README.md missing offline demo command');
  assert.match(readme, /v3\.11\.0/, 'README.md must reference v3.11.0');
  assert.match(readme, /\bmain\b/, 'README.md must reference main');
  assert.ok(readme.includes('README.ar.md'), 'README.md must link to README.ar.md');
  assert.equal(/[\u0600-\u06FF]/.test(readme), false, 'README.md must stay 100% English with zero Arabic characters');
  assert.ok(readme.includes('[docs/TROUBLESHOOTING-AND-QUOTA.md](docs/TROUBLESHOOTING-AND-QUOTA.md)'), 'README.md missing quota guide link');
  assert.ok(readme.includes('SECURITY.md'), 'README.md missing SECURITY.md link');

  for (const name of SKILL_NAMES) {
    const skillLink = `skills/${name}/SKILL.md`;
    assert.ok(readme.includes(skillLink), `README.md missing skill link: ${skillLink}`);
    assert.equal(existsSync(join(REPO_ROOT, skillLink)), true, `skill link target missing: ${skillLink}`);
  }

  for (const command of ['/demo', '/remind', '/reminders', '/mydata', '/fx', '/weather', '/paper', '/sticker']) {
    assert.ok(readme.includes(command), `README.md missing Telegram command: ${command}`);
  }
  assert.match(readme, /ambiguous/i, 'README.md missing ambiguous reminder review');
  assert.match(readme, /B25/, 'README.md missing guest-first B25 privacy');

  for (const compatibility of [
    'Node.js 24+',
    'Python 3.12+',
    'Windows 11',
    'Linux',
    'macOS',
    'Cloudflare Workers Free',
    'MCP',
    'A2A v1.0',
  ]) {
    assert.ok(readme.includes(compatibility), `README.md missing compatibility item: ${compatibility}`);
  }
});

test('README.ar.md covers Arabic positioning, demo, skills, Telegram, architecture, compatibility, privacy/GDPR, and $0 limits', () => {
  const readmeAr = read('README.ar.md');

  assert.ok(readmeAr.includes('Hand off a task between AI tools. Go offline. Catch up in order.'), 'README.ar.md missing exact positioning headline');
  assert.match(readmeAr, /[\u0600-\u06FF]/, 'README.ar.md must contain Arabic text');
  assert.ok(readmeAr.includes('node examples/demo.mjs'), 'README.ar.md missing zero-key demo command');
  assert.match(readmeAr, /60\s*ثانية/, 'README.ar.md missing 60-second demo section');
  assert.match(readmeAr, /البنية|المعمارية/, 'README.ar.md missing architecture overview');
  assert.match(readmeAr, /التوافق/, 'README.ar.md missing compatibility matrix');
  assert.match(readmeAr, /GDPR/, 'README.ar.md missing GDPR/privacy deletion mention');
  assert.match(readmeAr, /الخصوصية/, 'README.ar.md missing privacy section');
  assert.match(readmeAr, /21/, 'README.ar.md missing 21-language bot mention');
  assert.match(readmeAr, /\$0/, 'README.ar.md missing $0 cost mention');

  for (const name of SKILL_NAMES) {
    const skillLink = `skills/${name}/SKILL.md`;
    assert.ok(readmeAr.includes(skillLink), `README.ar.md missing skill link: ${skillLink}`);
    assert.equal(existsSync(join(REPO_ROOT, skillLink)), true, `skill link target missing: ${skillLink}`);
  }
  for (const command of ['/demo', '/remind', '/reminders', '/mydata', '/fx', '/weather', '/paper', '/sticker']) {
    assert.ok(readmeAr.includes(command), `README.ar.md missing Telegram command: ${command}`);
  }
  for (const compatibility of ['Node.js 24+', 'Python 3.12+', 'Windows 11', 'Linux', 'macOS', 'Cloudflare Workers Free', 'MCP', 'A2A v1.0']) {
    assert.ok(readmeAr.includes(compatibility), `README.ar.md missing compatibility item: ${compatibility}`);
  }
});

test('docs/TROUBLESHOOTING-AND-QUOTA.md documents $0 limits, degradation ladder, troubleshooting matrix, handoff cookbook, and FIX-17', () => {
  const doc = read('docs/TROUBLESHOOTING-AND-QUOTA.md');

  for (const term of ['Cloudflare Workers Free', 'SQLite Durable Objects', '5M', 'rowsRead', '100k', 'rowsWritten']) {
    assert.ok(doc.includes(term), `TROUBLESHOOTING doc missing quota term: ${term}`);
  }
  for (const tier of ['10', '100', '1,000', '10,000']) {
    assert.ok(doc.includes(tier), `TROUBLESHOOTING doc missing capacity tier: ${tier}`);
  }

  // Degradation ladder order
  assert.ok(
    doc.includes('`cache` -> `skip background recs` -> `defer non-critical alarms` -> `503 Retry-After` load-shed'),
    'degradation ladder line missing expected order',
  );
  const numberedSteps = [
    doc.indexOf('1. **Cache**'),
    doc.indexOf('2. **Skip background recommendations**'),
    doc.indexOf('3. **Defer non-critical alarms**'),
    doc.indexOf('4. **503'),
  ];
  for (let i = 0; i < numberedSteps.length; i += 1) {
    assert.ok(numberedSteps[i] >= 0, `missing degradation step ${i + 1}`);
    if (i > 0) assert.ok(numberedSteps[i] > numberedSteps[i - 1], `degradation step ${i + 1} out of order`);
  }
  assert.ok(doc.includes('Retry-After'), 'TROUBLESHOOTING doc missing Retry-After');

  // Troubleshooting matrix coverage
  for (const term of ['401', '403', '429', 'ambiguous', 'wrangler.local.jsonc', 'CRLF/LF']) {
    assert.ok(doc.includes(term), `TROUBLESHOOTING doc missing troubleshooting item: ${term}`);
  }
  assert.match(doc, /offline sync/i, 'TROUBLESHOOTING doc missing offline sync row');

  // Multi-agent handoff cookbook
  const cookbookTerms = ['OpenCode', 'Antigravity', 'Claude Code', 'Goose', 'Codex', 'gpt-6-luna', 'low'];
  for (const term of cookbookTerms) {
    assert.ok(doc.includes(term), `TROUBLESHOOTING doc missing cookbook term: ${term}`);
  }

  // FIX-17 separation note
  assert.ok(doc.includes('FIX-17'), 'TROUBLESHOOTING doc missing FIX-17 note');
  assert.match(doc, /\.agents\//, 'TROUBLESHOOTING doc missing .agents/ separation note');
  assert.match(doc, /public demo/i, 'TROUBLESHOOTING doc missing public demo separation note');
});

test('skills/README.md catalogs all 8 MIT skills and mentions the troubleshooting guide', () => {
  const skillsReadme = read('skills/README.md');
  assertCleanText(skillsReadme, 'skills/README.md');
  for (const name of SKILL_NAMES) {
    assert.ok(skillsReadme.includes(`./${name}/SKILL.md`), `skills/README.md missing link: ./${name}/SKILL.md`);
  }
  assert.ok(skillsReadme.includes('8'), 'skills/README.md should state all 8 skills');
  assert.ok(skillsReadme.includes('MIT'), 'skills/README.md missing MIT license mention');
  assert.ok(skillsReadme.includes('docs/TROUBLESHOOTING-AND-QUOTA.md'), 'skills/README.md missing quota guide link');
});

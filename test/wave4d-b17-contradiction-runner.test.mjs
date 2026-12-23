import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  detectClaimContradiction,
  runTelegramSuperpower,
  verifySupportingSources,
} from '../src/telegram-superpower.mjs';

test('B17 exact matrix: EN/AR negation, unrelated, and numeric contradiction', () => {
  // 1. Exact support -> verified
  const ok = verifySupportingSources(
    'Paris is the capital of France.',
    [{ url: 'https://example.invalid/fr', snippet: 'Paris is the capital of France.' }],
  );
  assert.equal(ok.visitedSources[0].verified, true);
  assert.equal(ok.visitedSources[0].contradicted, false);
  assert.equal(ok.visitedSources[0].status, 'verified');
  assert.equal(ok.citedSources.length, 1);
  assert.equal(ok.contradictedSources.length, 0);

  // 2. EN negation -> rejected/contradicted
  const neg = verifySupportingSources(
    'Paris is the capital of France.',
    [{ url: 'https://example.invalid/fr-neg', snippet: 'Paris is not the capital of France.' }],
  );
  assert.equal(neg.visitedSources[0].verified, false);
  assert.equal(neg.visitedSources[0].contradicted, true);
  assert.equal(neg.visitedSources[0].status, 'contradicted');
  assert.equal(neg.visitedSources[0].contradictionReason, 'negation_mismatch');
  assert.equal(neg.visitedSources[0].supportingSnippet, null);
  assert.ok(neg.visitedSources[0].contradictingSnippet?.includes('not the capital'));
  assert.equal(neg.citedSources.length, 0);
  assert.equal(neg.contradictedSources.length, 1);

  // 3. Unrelated -> rejected (not contradicted)
  const unrelated = verifySupportingSources(
    'Paris is the capital of France.',
    [{ url: 'https://example.invalid/cats', snippet: 'Cats are household pets.' }],
  );
  assert.equal(unrelated.visitedSources[0].verified, false);
  assert.equal(unrelated.visitedSources[0].contradicted, false);
  assert.equal(unrelated.visitedSources[0].status, 'rejected');
  assert.equal(unrelated.citedSources.length, 0);
  assert.equal(unrelated.contradictedSources.length, 0);

  // 4. Arabic negation -> rejected/contradicted
  const arNeg = verifySupportingSources(
    'باريس عاصمة فرنسا',
    [{ url: 'https://example.invalid/ar', snippet: 'باريس ليست عاصمة فرنسا' }],
  );
  assert.equal(arNeg.visitedSources[0].verified, false);
  assert.equal(arNeg.visitedSources[0].contradicted, true);
  assert.equal(arNeg.visitedSources[0].status, 'contradicted');
  assert.equal(arNeg.citedSources.length, 0);
  assert.equal(arNeg.contradictedSources.length, 1);

  // 5. Numeric mismatch -> rejected/contradicted
  const num = verifySupportingSources(
    'Boiling point is 100 C',
    [{ url: 'https://example.invalid/boil', snippet: 'Boiling point is 78 C' }],
  );
  assert.equal(num.visitedSources[0].verified, false);
  assert.equal(num.visitedSources[0].contradicted, true);
  assert.equal(num.visitedSources[0].status, 'contradicted');
  assert.equal(num.visitedSources[0].contradictionReason, 'numeric_mismatch');
  assert.equal(num.citedSources.length, 0);
  assert.equal(num.contradictedSources.length, 1);
});

test('B17 extended EN+AR negation, refutation markers, antonyms, and Arabic digits', () => {
  const contradictingPairs = [
    ['Paris is the capital of France.', "Paris isn't the capital of France."],
    ['The rules are active for users.', "The rules aren't active for users."],
    ['The valve was open yesterday.', "The valve wasn't open yesterday."],
    ['Users need a password to log in.', "Users don't need a password to log in."],
    ['Water freezes at zero degrees.', "Water doesn't freeze at zero degrees."],
    ['The team won the match.', "The team didn't win the match."],
    ['Paris is the capital of France.', 'Paris is never the capital of France.'],
    ['Paris is the capital of France.', 'Paris is no longer the capital of France.'],
    ['Paris is the capital of France.', 'It is false that Paris is the capital of France.'],
    ['Paris is the capital of France.', 'The statement that Paris is the capital of France is incorrect.'],
    ['Paris is the capital of France.', 'Officials denied that Paris is the capital of France.'],
    ['The reaction is exothermic in water.', 'The reaction is endothermic in water.'],
    ['Pressure will increase during heating.', 'Pressure will decrease during heating.'],
    ['Batch yield is 10 kg.', 'Batch yield is 20 kg.'],
    ['درجة الغليان 100 مئوية', 'درجة الغليان 78 مئوية'],
    ['باريس عاصمة فرنسا', 'باريس ليس عاصمة فرنسا'],
    ['باريس عاصمة فرنسا', 'باريس غير عاصمة فرنسا'],
    ['النظام يعمل بكفاءة', 'النظام لا يعمل بكفاءة'],
    ['المشروع نجح بالكامل', 'المشروع لم ينجح بالكامل'],
    ['الأسعار سترتفع قريباً', 'الأسعار لن ترتفع قريباً'],
    ['باريس عاصمة فرنسا', 'باريس مش عاصمة فرنسا'],
    ['باريس عاصمة فرنسا', 'باريس ما عادت عاصمة فرنسا'],
    ['باريس عاصمة فرنسا', 'هذا خطأ وعكس الواقع أن باريس عاصمة فرنسا'],
    ['التفاعل طارد للحرارة', 'التفاعل ماص للحرارة'],
  ];

  for (const [claim, source] of contradictingPairs) {
    const res = verifySupportingSources(claim, [{ url: 'https://example.invalid/src', snippet: source }]);
    assert.equal(res.visitedSources[0].verified, false, `must reject: "${claim}" vs "${source}"`);
    assert.equal(res.visitedSources[0].contradicted, true, `must flag contradicted: "${claim}" vs "${source}"`);
    assert.equal(res.citedSources.length, 0, `must never cite: "${claim}" vs "${source}"`);
  }

  // Non-contradictory edge cases must remain allowed
  const okNegOther = verifySupportingSources(
    'Paris is the capital of France.',
    [{ url: 'https://example.invalid/lyon', snippet: 'Paris is the capital of France, not Lyon.' }],
  );
  assert.equal(okNegOther.visitedSources[0].verified, true);
  assert.equal(okNegOther.visitedSources[0].contradicted, false);

  assert.equal(detectClaimContradiction('ما هو التفاعل الطارد؟', 'ما هو التفاعل الطارد؟'), null);
});

test('B17 multi-sentence source: any contradicting sentence blocks verification', () => {
  const res = verifySupportingSources(
    'Paris is the capital of France.',
    [{
      sourceId: 'S1',
      url: 'https://example.invalid/mixed',
      title: 'France Guide',
      snippet: 'Paris is the capital of France. Correction: Paris is not the capital of France.',
    }],
  );
  assert.equal(res.visitedSources[0].verified, false);
  assert.equal(res.visitedSources[0].contradicted, true);
  assert.equal(res.visitedSources[0].status, 'contradicted');
  assert.equal(res.citedSources.length, 0);
  assert.equal(res.contradictedSources.length, 1);
});

test('B17 runTelegramSuperpower sets insufficientEvidence=true when only contradicting source exists', async () => {
  const res = await runTelegramSuperpower({
    prompt: 'Check this page https://example.com/paris',
    env: { AI: { run: async () => ({ response: 'Paris is the capital of France.' }) } },
    fetchImpl: async () => new Response(
      '<html><title>Paris Facts</title><p>Paris is not the capital of France.</p></html>',
      { headers: { 'content-type': 'text/html' } },
    ),
  });
  assert.equal(res.evidenceStatus, 'contradicted');
  assert.equal(res.insufficientEvidence, true);
  assert.equal(res.sources.length, 0);
  assert.equal(res.citedSources.length, 0);
  assert.equal(res.contradictedSources.length, 1);
  assert.equal(res.visitedSources[0].status, 'contradicted');
  assert.equal(res.visitedSources[0].verified, false);
  assert.ok(!res.output.includes('Sources:'), 'contradicting source must not appear under Sources:');
  assert.ok(!res.output.includes('https://example.com/paris'), 'contradicting URL must not be appended as evidence');
  assert.match(res.output, /contradicted/i);
  assert.match(res.output, /insufficient verified evidence/i);
});

test('B17 runTelegramSuperpower keeps valid source and excludes contradicting source when mixed', async () => {
  const res = await runTelegramSuperpower({
    prompt: 'Compare https://example.com/good and https://example.com/bad',
    env: { AI: { run: async () => ({ response: 'Paris is the capital of France.' }) } },
    fetchImpl: async (url) => {
      if (String(url).includes('/good')) {
        return new Response('<html><title>Good</title><p>Paris is the capital of France.</p></html>', {
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('<html><title>Bad</title><p>Paris is not the capital of France.</p></html>', {
        headers: { 'content-type': 'text/html' },
      });
    },
  });
  assert.equal(res.evidenceStatus, 'verified');
  assert.equal(res.insufficientEvidence, false);
  assert.deepEqual(res.citedSources.map(s => s.url), ['https://example.com/good']);
  assert.deepEqual(res.contradictedSources.map(s => s.url), ['https://example.com/bad']);
  assert.ok(res.output.includes('https://example.com/good'));
  assert.ok(!res.output.includes('https://example.com/bad'));
});

function extractPreflightScript() {
  const wf = readFileSync(new URL('../.github/workflows/cloud-agent-runner.yml', import.meta.url), 'utf8');
  const preflightIdx = wf.indexOf('- name: Preflight ASCII header/token validation');
  const executeIdx = wf.indexOf('- name: Execute cloud task & report back to Bridge Worker');
  assert.ok(preflightIdx > 0, 'preflight step must exist');
  assert.ok(executeIdx > preflightIdx, 'preflight step must run BEFORE Execute cloud task');
  const match = wf.match(/node --input-type=module - << 'PREFLIGHT_EOF'\r?\n([\s\S]*?)\r?\n\s+PREFLIGHT_EOF/);
  assert.ok(match, 'PREFLIGHT_EOF script block must exist');
  return match[1].replace(/^[ ]{10}/gm, '');
}

function runPreflight(envOverrides = {}) {
  const script = extractPreflightScript();
  const baseEnv = {
    PATH: process.env.PATH || '',
    GITHUB_EVENT_NAME: 'repository_dispatch',
    TARGET_AGENT: 'gemini',
    JOB_KEY: 'job-1',
    LEASE_TOKEN: '1',
    BRIDGE_WORKER_URL: 'https://bridge.example.workers.dev',
    BRIDGE_JOB_CALLBACK_TOKEN: 'valid_token_123',
    CLOUD_CALLBACK_SECRET: 'valid_cloud_456',
    CF_HMAC_SECRET: 'valid_hmac_789',
    CF_WEBHOOK_SHARED_SECRET: '',
    GEMINI_API_KEY: 'AIzaSyFakeAsciiKey123',
    ...envOverrides,
  };
  return spawnSync(process.execPath, ['--input-type=module'], {
    input: script,
    env: baseEnv,
    encoding: 'utf8',
  });
}

test('cloud-agent-runner.yml preflight passes on valid printable ASCII tokens and HTTPS origin', () => {
  const res = runPreflight();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[preflight\] OK/);
});

test('cloud-agent-runner.yml preflight rejects non-Latin, whitespace, empty, and bad origin with ZERO secret leak', () => {
  const nonLatinSecret = 'tok-prefix-م-secret-suffix';
  const rNonLatin = runPreflight({ BRIDGE_JOB_CALLBACK_TOKEN: nonLatinSecret });
  assert.equal(rNonLatin.status, 1);
  assert.match(rNonLatin.stderr, /BRIDGE_JOB_CALLBACK_TOKEN: ERR_NON_ASCII_HEADER/);
  assert.ok(!rNonLatin.stderr.includes('م'), 'must NEVER leak non-Latin character');
  assert.ok(!rNonLatin.stderr.includes('tok-prefix'), 'must NEVER leak secret prefix');
  assert.ok(!rNonLatin.stderr.includes('secret-suffix'), 'must NEVER leak secret suffix');

  const wsSecret = 'abc def\n';
  const rWs = runPreflight({ CLOUD_CALLBACK_SECRET: wsSecret });
  assert.equal(rWs.status, 1);
  assert.match(rWs.stderr, /CLOUD_CALLBACK_SECRET: ERR_WHITESPACE/);
  assert.ok(!rWs.stderr.includes('abc'), 'must NEVER leak secret value');

  const hmacBad = 'hmac-م-val';
  const rHmac = runPreflight({ CF_HMAC_SECRET: hmacBad });
  assert.equal(rHmac.status, 1);
  assert.match(rHmac.stderr, /CF_HMAC_SECRET: ERR_NON_ASCII_HEADER/);
  assert.ok(!rHmac.stderr.includes('hmac-'), 'must NEVER leak secret value');
  assert.ok(!rHmac.stderr.includes('م'), 'must NEVER leak non-Latin character');

  const rEmptyGem = runPreflight({ GEMINI_API_KEY: '' });
  assert.equal(rEmptyGem.status, 1);
  assert.match(rEmptyGem.stderr, /GEMINI_API_KEY: ERR_EMPTY/);

  const rNoCb = runPreflight({
    BRIDGE_JOB_CALLBACK_TOKEN: '',
    CLOUD_CALLBACK_SECRET: '',
    CF_HMAC_SECRET: '',
    CF_WEBHOOK_SHARED_SECRET: '',
  });
  assert.equal(rNoCb.status, 1);
  assert.match(rNoCb.stderr, /BRIDGE_CALLBACK_CREDENTIAL: ERR_EMPTY/);

  const rBadUrl = runPreflight({ BRIDGE_WORKER_URL: 'http://secret.internal.example/path' });
  assert.equal(rBadUrl.status, 1);
  assert.match(rBadUrl.stderr, /BRIDGE_WORKER_URL: ERR_INVALID_ORIGIN/);
  assert.ok(!rBadUrl.stderr.includes('secret.internal.example'), 'must NEVER leak URL value');

  const rNonAsciiUrl = runPreflight({ BRIDGE_WORKER_URL: 'https://م.example.com' });
  assert.equal(rNonAsciiUrl.status, 1);
  assert.match(rNonAsciiUrl.stderr, /BRIDGE_WORKER_URL: ERR_NON_ASCII_HEADER/);
  assert.ok(!rNonAsciiUrl.stderr.includes('م'), 'must NEVER leak URL character');

  // Non-bridge chemeng-cloud dispatch does not require GEMINI_API_KEY
  const rChem = runPreflight({
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    TARGET_AGENT: 'chemeng-cloud',
    JOB_KEY: '',
    LEASE_TOKEN: '',
    GEMINI_API_KEY: '',
    BRIDGE_WORKER_URL: '',
  });
  assert.equal(rChem.status, 0, rChem.stderr);
});

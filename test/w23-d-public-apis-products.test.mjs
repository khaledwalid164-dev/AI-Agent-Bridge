// W23-D tests: Expanded $0 Public APIs (PubChem, arXiv linear XML, Hacker News,
// Wikipedia EN/AR), live GitHub Pages interactive user products, SURF-02 clean
// self-host template, Codeforces 2291 case study, and v3.20.0 English DX polish.
// Low-entropy fixtures and mocked fetch only — zero external network calls.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  PUBLIC_API_ALLOWED_HOSTS,
  PUBLIC_API_COMMANDS,
  fetchArxivPapers,
  fetchChemCompound,
  fetchHackerNews,
  fetchWikipediaSummary,
  formatPublicApiResult,
  parsePublicApiCommand,
  publicApiUsageText,
  resolvePublicApiCommandSync,
  runPublicApiCommand,
} from '../src/public-apis-toolkit.mjs';
import { handleEdgeDashboardRequest } from '../src/edge-dashboard.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('W23-D Public APIs: allowlist includes PubChem, arXiv, Hacker News, and Wikipedia EN/AR', () => {
  for (const host of [
    'pubchem.ncbi.nlm.nih.gov',
    'export.arxiv.org',
    'hacker-news.firebaseio.com',
    'en.wikipedia.org',
    'ar.wikipedia.org',
  ]) {
    assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes(host), `missing allowlisted host: ${host}`);
  }
  for (const cmd of ['chem', 'pubchem', 'arxiv', 'hn', 'hackernews', 'wiki', 'wikipedia']) {
    assert.ok(PUBLIC_API_COMMANDS.includes(cmd), `missing PUBLIC_API_COMMANDS entry: ${cmd}`);
  }
});

test('W23-D fetchChemCompound: parses PubChem PUG REST, strips bidi, cancels on error, and rejects empty input', async () => {
  const empty = await fetchChemCompound('');
  assert.equal(empty.ok, false);

  let canceled = 0;
  const errRes = await fetchChemCompound('aspirin', {
    fetchImpl: async () => ({
      status: 404,
      ok: false,
      headers: new Headers(),
      body: { cancel: async () => { canceled += 1; } },
    }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(canceled, 1);

  const okRes = await fetchChemCompound('aspirin', {
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      assert.match(String(url), /^https:\/\/pubchem\.ncbi\.nlm\.nih\.gov\/rest\/pug\/compound\/name\/aspirin\/property\//);
      return Response.json({
        PropertyTable: {
          Properties: [{
            CID: 2244,
            MolecularFormula: 'C9H8O4\u202E',
            MolecularWeight: '180.16',
            IUPACName: '2-acetyloxybenzoic acid',
            CanonicalSMILES: 'CC(=O)OC1=CC=CC=C1C(=O)O',
          }],
        },
      });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.kind, 'chem');
  assert.equal(okRes.cid, 2244);
  assert.equal(okRes.formula, 'C9H8O4');
  assert.equal(okRes.molecularWeight, '180.16');
  assert.match(formatPublicApiResult(okRes), /PubChem Compound — aspirin/);
  assert.match(formatPublicApiResult(okRes, { arabic: true }), /PubChem/);
});

test('W23-D fetchArxivPapers: linear XML parser (zero ReDoS), entity decoding, and HTTPS upgrade', async () => {
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2601.00001v1</id>
    <published>2026-01-02T00:00:00Z</published>
    <title>Multi-Agent\n  Routing &amp; Control</title>
    <summary>Lagrangian &lt;exact&gt; solver for DAG tasks.\u202E</summary>
    <author><name>Alice Example</name></author>
    <author><name>Bob Example</name></author>
  </entry>
</feed>`;

  const res = await fetchArxivPapers('multi-agent routing', {
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      assert.match(String(url), /^https:\/\/export\.arxiv\.org\/api\/query\?search_query=all:/);
      return new Response(atomXml, { status: 200, headers: { 'content-type': 'application/atom+xml' } });
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'arxiv');
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].title, 'Multi-Agent Routing & Control');
  assert.equal(res.items[0].url, 'https://arxiv.org/abs/2601.00001v1');
  assert.equal(res.items[0].published, '2026-01-02');
  assert.equal(res.items[0].summary, 'Lagrangian <exact> solver for DAG tasks.');
  assert.deepEqual(res.items[0].authors, ['Alice Example', 'Bob Example']);
  assert.match(formatPublicApiResult(res), /arXiv Preprints/);

  // Non-Atom payload fails closed
  const bad = await fetchArxivPapers('test', {
    fetchImpl: async () => new Response('not atom xml', { status: 200 }),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_upstream_payload');

  // Linear-time stress check on adversarial unclosed <entry tags (no ReDoS)
  const adversarial = '<feed>' + '<entry><title>x'.repeat(2000) + '</feed>';
  const t0 = performance.now();
  const fastRes = await fetchArxivPapers('stress', {
    fetchImpl: async () => new Response(adversarial, { status: 200 }),
  });
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.items.length, 0);
  assert.ok(performance.now() - t0 < 100, 'arXiv XML parser must remain linear-time');
});

test('W23-D fetchHackerNews: caps item subrequests to max 5 and sanitizes URLs', async () => {
  const calls = [];
  const res = await fetchHackerNews(25, {
    fetchImpl: async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith('/v0/topstories.json')) {
        return Response.json([101, 102, 103, 104, 105, 106, 107]);
      }
      const id = Number(u.match(/item\/(\d+)\.json$/)?.[1]);
      return Response.json({
        id,
        title: `Story ${id}\u202E`,
        url: id === 102 ? 'http://insecure.example.com/item' : `https://example.org/story/${id}`,
        score: id * 2,
        by: 'builder',
      });
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'hn');
  assert.equal(res.items.length, 5);
  assert.equal(calls.length, 6, '1 topstories + max 5 item subrequests');
  assert.equal(res.items[0].title, 'Story 101');
  assert.equal(res.items[1].url, null, 'non-HTTPS story URL must be stripped');
  assert.match(formatPublicApiResult(res), /Hacker News Top Stories/);
});

test('W23-D fetchWikipediaSummary: supports EN/AR, rejects unsupported lang, and formats cleanly', async () => {
  const badLang = await fetchWikipediaSummary('Cairo', 'fr');
  assert.equal(badLang.ok, false);

  const enRes = await fetchWikipediaSummary('Distillation column', 'en', {
    fetchImpl: async (url) => {
      assert.match(String(url), /^https:\/\/en\.wikipedia\.org\/api\/rest_v1\/page\/summary\/Distillation_column$/);
      return Response.json({
        title: 'Distillation',
        description: 'Separation process',
        extract: 'Distillation separates mixtures by boiling point.',
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Distillation' } },
      });
    },
  });
  assert.equal(enRes.ok, true);
  assert.equal(enRes.lang, 'en');
  assert.match(formatPublicApiResult(enRes), /Wikipedia \(en\) — Distillation/);

  const arRes = await fetchWikipediaSummary('القاهرة', 'ar', {
    fetchImpl: async (url) => {
      assert.match(String(url), /^https:\/\/ar\.wikipedia\.org\/api\/rest_v1\/page\/summary\//);
      return Response.json({
        title: 'القاهرة',
        extract: 'عاصمة جمهورية مصر العربية.',
        content_urls: { desktop: { page: 'https://ar.wikipedia.org/wiki/%D8%A7%D9%84%D9%82%D8%A7%D9%87%D8%B1%D8%A9' } },
      });
    },
  });
  assert.equal(arRes.ok, true);
  assert.equal(arRes.lang, 'ar');
  assert.match(formatPublicApiResult(arRes, { arabic: true }), /ويكيبيديا \(ar\)/);
});

test('W23-D command parser & sync resolver wire /chem, /arxiv, /hn, and /wiki', async () => {
  const pChem = parsePublicApiCommand('/pubchem ethanol');
  assert.equal(pChem.kind, 'chem');
  assert.equal(pChem.name, 'ethanol');

  const pArxiv = parsePublicApiCommand('/arxiv bitmask dp');
  assert.equal(pArxiv.kind, 'arxiv');
  assert.equal(pArxiv.query, 'bitmask dp');

  const pHn = parsePublicApiCommand('/hn 3');
  assert.equal(pHn.kind, 'hn');
  assert.equal(pHn.limit, 3);

  const pWiki = parsePublicApiCommand('/wiki ar القاهرة');
  assert.equal(pWiki.kind, 'wiki');
  assert.equal(pWiki.lang, 'ar');
  assert.equal(pWiki.topic, 'القاهرة');

  assert.match(publicApiUsageText('chem'), /\/chem/);
  assert.match(publicApiUsageText('arxiv'), /\/arxiv/);
  assert.match(publicApiUsageText('hn'), /\/hn/);
  assert.match(publicApiUsageText('wiki'), /\/wiki/);

  const syncChem = resolvePublicApiCommandSync('/chem benzene');
  assert.equal(syncChem.handled, true);
  assert.equal(syncChem.source, 'pubchem.ncbi.nlm.nih.gov');

  const runArxiv = await runPublicApiCommand(parsePublicApiCommand('/arxiv dag'), {
    fetchImpl: async () => new Response('<feed><entry><title>DAG</title><id>https://arxiv.org/abs/1</id><published>2026-01-01</published><summary>Ok</summary></entry></feed>', { status: 200 }),
  });
  assert.equal(runArxiv.ok, true);
  assert.equal(runArxiv.items[0].title, 'DAG');
});

test('W23-D docs/index.html & edge-dashboard: 4 live browser products, CF-2291, bridge-rs, and strict CSP', async () => {
  const html = read('docs/index.html');
  for (const id of ['wbA2aBtn', 'wbApisCard', 'wbGuardRun', 'wbChemTabs', 'btnCalcIdeal', 'btnCalcCarnot', 'btnCalcLmtd', 'btnCalcUnits']) {
    assert.ok(html.includes(id), `docs/index.html missing interactive workbench element: ${id}`);
  }
  for (const needle of ['v3.20.0', 'bridge-rs', 'CODEFORCES-2291-CASE-STUDY.md', 'codeforces-2291-solver', 'pubchem.ncbi.nlm.nih.gov', 'hacker-news.firebaseio.com']) {
    assert.ok(html.includes(needle), `docs/index.html missing ${needle}`);
  }

  const dashRes = handleEdgeDashboardRequest(new Request('https://example.test/dashboard'), {});
  assert.equal(dashRes.status, 200);
  const csp = dashRes.headers.get('content-security-policy') || '';
  assert.equal(csp.includes('unsafe-inline'), false);
  const dashHtml = await dashRes.text();
  assert.equal(/style\s*=/.test(dashHtml), false);
  assert.ok(dashHtml.includes('AI-Agent-Bridge v3.20.0'));
  assert.ok(dashHtml.includes('Interactive Workbench'));
  assert.ok(dashHtml.includes('bridge-rs'));
  assert.ok(dashHtml.includes('CODEFORCES-2291-CASE-STUDY.md'));
});

test('W23-D SURF-02, README.md (0 Arabic chars), and CODEFORCES-2291-CASE-STUDY.md', () => {
  const selfhost = read('wrangler.selfhost.example.jsonc');
  for (const forbidden of [/khaledwalid164/i, /C0CML04BXS6/i, /4271aa68f3c581/i, /@gmail\.com/i, /xox[baprs]-/i, /AIza/]) {
    assert.equal(forbidden.test(selfhost), false, `wrangler.selfhost.example.jsonc matched forbidden pattern: ${forbidden}`);
  }
  assert.ok(selfhost.includes('REPLACE_WITH_SLACK_CHANNEL_ID'));
  assert.ok(selfhost.includes('REPLACE_WITH_NOTION_DB_ID'));
  assert.ok(selfhost.includes('REPLACE_WITH_OWNER/REPO'));

  const readme = read('README.md');
  assert.equal(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(readme), false);
  assert.ok(readme.includes('v3.20.0'));
  assert.ok(readme.includes('Live `$0` Products You Can Use Right Now'));
  assert.ok(readme.includes('docs/CODEFORCES-2291-CASE-STUDY.md'));
  assert.ok(readme.includes('bridge-rs'));

  const cfDoc = read('docs/CODEFORCES-2291-CASE-STUDY.md');
  assert.ok(existsSync(path.join(ROOT, 'docs', 'CODEFORCES-2291-CASE-STUDY.md')));
  for (const term of [
    'https://github.com/khaledwalid164-dev/codeforces-2291-solver',
    'Transitive DAG Closure',
    'Bitmask DP',
    'Lagrangian',
    '13.7–18.8M moves/sec',
    '350/350 VALID',
    '111/111 AC',
    '3,388 rowsWritten',
    '63/64',
    'v3.20.0',
  ]) {
    assert.ok(cfDoc.includes(term), `CODEFORCES-2291-CASE-STUDY.md missing: ${term}`);
  }
});

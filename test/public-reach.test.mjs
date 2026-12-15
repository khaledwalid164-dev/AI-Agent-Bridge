import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import {
  isPublicReachEnabled,
  parsePublicReachAllowlist,
  publicReachDoctor,
  publicReachStatus,
  redactPublicReachUrl,
  resetPublicReachQuotaForTests,
  runPublicReach,
  sanitizePublicReachLink,
  validatePublicReachUrl,
  youtubeVideoId,
} from '../src/public-reach.mjs';

beforeEach(() => resetPublicReachQuotaForTests());

const ON = { PUBLIC_REACH_ENABLED: '1', PUBLIC_REACH_ALLOWLIST: 'example.com,www.w3.org' };

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const route = routes[String(url)] ?? routes['*'];
    if (!route) return new Response('not found', { status: 404 });
    if (typeof route === 'function') return route(String(url), init);
    // Rebuild instead of clone(): cancelling a cloned (teed) body
    // reader can leave the sibling branch pending forever.
    return new Response(await route.clone().text(), { status: route.status, headers: route.headers });
  };
  return { calls, fetchImpl };
}

function assertGetOnly(calls) {
  for (const call of calls) {
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'manual');
    const headers = Object.fromEntries(Object.entries(call.init.headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.match(headers['user-agent'], /PublicReach/);
  }
}

test('gate is exact-1 only, default off, and makes no network call', async () => {
  for (const env of [{}, { PUBLIC_REACH_ENABLED: '0' }, { PUBLIC_REACH_ENABLED: 'true' },
    { PUBLIC_REACH_ENABLED: ' 1' }, { PUBLIC_REACH_ENABLED: 1 }, { PUBLIC_REACH_ENABLED: '01' }]) {
    assert.equal(isPublicReachEnabled(env), false);
    const { calls, fetchImpl } = mockFetch({ '*': new Response('x') });
    const result = await runPublicReach({ env, channel: 'github', target: 'octocat/Hello-World', fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'disabled');
    assert.equal(calls.length, 0);
    assert.equal(result.content_trust.classification, 'untrusted_external_content');
  }
  assert.equal(isPublicReachEnabled({ PUBLIC_REACH_ENABLED: '1' }), true);
});

test('allowlist parsing keeps exact hostnames only', () => {
  const hosts = parsePublicReachAllowlist({
    PUBLIC_REACH_ALLOWLIST: 'Example.COM, www.w3.org; *.evil.com https://x.com a.com:8443 localhost',
  });
  assert.deepEqual([...hosts].sort(), ['example.com', 'www.w3.org']);
  assert.equal(parsePublicReachAllowlist({}).size, 0);
  assert.equal(parsePublicReachAllowlist({ PUBLIC_REACH_ALLOWLIST: '' }).size, 0);
  const status = publicReachStatus(ON);
  assert.equal(status.enabled, true);
  assert.equal(status.allowlist_count, 2);
  assert.deepEqual(status.channels, ['web', 'github', 'rss', 'youtube']);
});

test('web/rss refuse with empty allowlist and for non-allowlisted hosts, before fetch', async () => {
  for (const [env, code] of [
    [{ PUBLIC_REACH_ENABLED: '1' }, 'allowlist_empty'],
    [{ PUBLIC_REACH_ENABLED: '1', PUBLIC_REACH_ALLOWLIST: '' }, 'allowlist_empty'],
    [{ PUBLIC_REACH_ENABLED: '1', PUBLIC_REACH_ALLOWLIST: 'other.example' }, 'host_not_allowlisted'],
  ]) {
    for (const channel of ['web', 'rss']) {
      const { calls, fetchImpl } = mockFetch({ '*': new Response('x') });
      const result = await runPublicReach({ env, channel, target: 'https://example.com/', fetchImpl });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code);
      assert.equal(calls.length, 0);
    }
  }
});

test('web channel parses title/excerpt with provenance, sha256, and untrusted label', async () => {
  const html = '<html><head><title>Example &amp; Co</title><script>evil()</script></head>' +
    '<body><h1>Hello</h1><p>Public page body.</p></body></html>';
  const { calls, fetchImpl } = mockFetch({
    'https://example.com/?token=abc123': new Response(html, { headers: { 'content-type': 'text/html' } }),
  });
  const result = await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/?token=abc123', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.data.title, 'Example & Co');
  assert.match(result.data.excerpt, /Hello Public page body\./);
  assert.doesNotMatch(result.data.excerpt, /evil/);
  assert.equal(result.provenance.http_status, 200);
  assert.match(result.provenance.sha256, /^[0-9a-f]{64}$/);
  assert.equal(result.provenance.requested_url, 'https://example.com/?token=%5BREDACTED%5D');
  assert.equal(result.content_trust.classification, 'untrusted_external_content');
  assertGetOnly(calls);
});

test('github repo and search use fixed api.github.com only', async () => {
  const repo = {
    full_name: 'octocat/Hello-World', description: 'demo', html_url: 'https://github.com/octocat/Hello-World',
    stargazers_count: 1, forks_count: 2, language: 'JavaScript', license: { spdx_id: 'MIT' },
    pushed_at: '2026-01-01T00:00:00Z', archived: false, fork: false, private: false,
  };
  const { calls, fetchImpl } = mockFetch({
    'https://api.github.com/repos/octocat/Hello-World': Response.json(repo),
    'https://api.github.com/search/repositories?q=agent%20reach&per_page=10':
      Response.json({ total_count: 1, items: [repo] }),
  });
  const one = await runPublicReach({ env: { PUBLIC_REACH_ENABLED: '1' }, channel: 'github', target: 'octocat/Hello-World', fetchImpl });
  assert.equal(one.ok, true);
  assert.equal(one.route, 'github-repo');
  assert.equal(one.data.repo.full_name, 'octocat/Hello-World');
  assert.equal(one.data.repo.license, 'MIT');
  const search = await runPublicReach({ env: { PUBLIC_REACH_ENABLED: '1' }, channel: 'github', target: 'agent reach', fetchImpl });
  assert.equal(search.ok, true);
  assert.equal(search.route, 'github-search');
  assert.equal(search.data.items.length, 1);
  assert.ok(calls.every(call => new URL(call.url).hostname === 'api.github.com'));
  assertGetOnly(calls);
  for (const bad of ['a/b/c', '../etc', 'owner/..', 'https://evil.example/x']) {
    const refused = await runPublicReach({ env: { PUBLIC_REACH_ENABLED: '1' }, channel: 'github', target: bad, fetchImpl });
    assert.equal(refused.ok, false, bad);
    assert.equal(refused.error.code, 'invalid_target', bad);
  }
});

test('youtube is oEmbed metadata only on fixed www.youtube.com', async () => {
  assert.equal(youtubeVideoId('jNQXAC9IVRw'), 'jNQXAC9IVRw');
  assert.equal(youtubeVideoId('https://www.youtube.com/watch?v=jNQXAC9IVRw'), 'jNQXAC9IVRw');
  assert.equal(youtubeVideoId('https://youtu.be/jNQXAC9IVRw'), 'jNQXAC9IVRw');
  assert.equal(youtubeVideoId('https://evil.example/watch?v=jNQXAC9IVRw'), null);
  const oembedUrl = 'https://www.youtube.com/oembed?url=' +
    encodeURIComponent('https://www.youtube.com/watch?v=jNQXAC9IVRw') + '&format=json';
  const { calls, fetchImpl } = mockFetch({
    [oembedUrl]: Response.json({
      title: 'Me at the zoo', author_name: 'jawed', author_url: 'https://www.youtube.com/@jawed',
      thumbnail_url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
      provider_name: 'YouTube', type: 'video', html: '<iframe src="https://www.youtube.com/embed/jNQXAC9IVRw"></iframe>',
    }),
  });
  const result = await runPublicReach({ env: { PUBLIC_REACH_ENABLED: '1' }, channel: 'youtube', target: 'jNQXAC9IVRw', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.data.title, 'Me at the zoo');
  assert.equal(result.data.transcript_status, 'out_of_scope_metadata_only');
  assert.equal(result.data.html, undefined);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).hostname, 'www.youtube.com');
  assertGetOnly(calls);
});

test('rss parses RSS and Atom, caps items, sanitizes links, refuses DOCTYPE', async () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>` +
    Array.from({ length: 12 }, (_, i) =>
      `<item><title>Post ${i}</title><link>https://example.com/p${i}?api_key=zzz</link>` +
      `<pubDate>Mon, 01 Dec 2026</pubDate><description>Summary ${i}</description></item>`).join('') +
    '</channel></rss>';
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title>' +
    '<entry><title>Entry</title><link href="https://example.com/e1"/><updated>2026-12-01</updated>' +
    '<summary>Atom summary</summary></entry></feed>';
  const { fetchImpl } = mockFetch({
    'https://example.com/feed': new Response(rss, { headers: { 'content-type': 'application/rss+xml' } }),
    'https://example.com/atom': new Response(atom),
    'https://example.com/evil': new Response('<!DOCTYPE rss [<!ENTITY x "y">]><rss><channel><item><title>x</title></item></channel></rss>'),
  });
  const feed = await runPublicReach({ env: ON, channel: 'rss', target: 'https://example.com/feed', fetchImpl });
  assert.equal(feed.ok, true);
  assert.equal(feed.data.feed_title, 'Feed');
  assert.equal(feed.data.items.length, 10);
  assert.equal(feed.data.items[0].link, 'https://example.com/p0?api_key=%5BREDACTED%5D');
  const atomResult = await runPublicReach({ env: ON, channel: 'rss', target: 'https://example.com/atom', fetchImpl });
  assert.equal(atomResult.ok, true);
  assert.equal(atomResult.data.items[0].link, 'https://example.com/e1');
  const evil = await runPublicReach({ env: ON, channel: 'rss', target: 'https://example.com/evil', fetchImpl });
  assert.equal(evil.ok, false);
  assert.equal(evil.error.code, 'parse_failed');
});

test('SSRF guard refuses private, reserved, and non-canonical targets', () => {
  const allowlist = new Set(['example.com', '127.0.0.1', '169.254.169.254', 'localhost']);
  const refused = [
    'http://example.com/', 'https://example.com:8443/', 'https://user:pass@example.com/',
    'https://localhost/', 'https://foo.localhost/', 'https://127.0.0.1/',
    'https://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/', 'https://192.168.1.1/',
    'https://[::1]/', 'https://[fd00:ec2::254]/', 'https://[fe80::1]/',
    'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/',
    'https://%65xample.com/', 'https://example.com.nip.io/', 'https://intranet/',
    'https://example.com\\@evil.example/', 'ftp://example.com/',
  ];
  for (const target of refused) {
    assert.throws(() => validatePublicReachUrl(target, { allowlist }), /./, target);
  }
  assert.equal(validatePublicReachUrl('https://example.com/path#frag', { allowlist }).toString(),
    'https://example.com/path');
});

test('redirects are manual, capped at 5, and every hop is re-validated', async () => {
  const redirect = location => new Response(null, { status: 302, headers: { location } });
  // Hop to a non-allowlisted host is refused.
  let mock = mockFetch({ 'https://example.com/a': redirect('https://evil.example/b') });
  let result = await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/a', fetchImpl: mock.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host_not_allowlisted');
  assert.equal(mock.calls.length, 1);
  // Downgrade to http is refused.
  mock = mockFetch({ 'https://example.com/a': redirect('http://example.com/b') });
  result = await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/a', fetchImpl: mock.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'ssrf_blocked');
  // Allowlisted hop succeeds and is recorded redacted.
  mock = mockFetch({
    'https://example.com/a': redirect('/b?session=zzz'),
    'https://example.com/b?session=zzz': new Response('<title>landed</title>ok'),
  });
  result = await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/a', fetchImpl: mock.fetchImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(result.provenance.redirect_chain, ['https://example.com/b?session=%5BREDACTED%5D']);
  // Endless redirects stop at the cap.
  mock = mockFetch({ '*': url => redirect(`${url}x`) });
  result = await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/a', fetchImpl: mock.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'too_many_redirects');
  assert.equal(mock.calls.length, 6);
  // GitHub redirect off the fixed host is refused.
  mock = mockFetch({ 'https://api.github.com/repos/octocat/Hello-World': redirect('https://evil.example/') });
  result = await runPublicReach({ env: { PUBLIC_REACH_ENABLED: '1' }, channel: 'github', target: 'octocat/Hello-World', fetchImpl: mock.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host_not_allowed');
});

test('byte cap truncates, quota bounds, timeout and HTTP errors are honest', async () => {
  const big = `<title>big</title>${'x'.repeat(5000)}`;
  let mock = mockFetch({ 'https://example.com/big': new Response(big) });
  let result = await runPublicReach({
    env: ON, channel: 'web', target: 'https://example.com/big',
    fetchImpl: mock.fetchImpl, limits: { maxBytes: 1024 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.truncated, true);
  assert.equal(result.provenance.bytes, 1024);

  resetPublicReachQuotaForTests();
  mock = mockFetch({ '*': new Response('<title>q</title>ok') });
  const quotaLimits = { quotaMaxRequests: 2, quotaWindowMs: 60_000 };
  assert.equal((await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/', fetchImpl: mock.fetchImpl, limits: quotaLimits })).ok, true);
  assert.equal((await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/', fetchImpl: mock.fetchImpl, limits: quotaLimits })).ok, true);
  result = await runPublicReach({ env: ON, channel: 'web', target: 'https://example.com/', fetchImpl: mock.fetchImpl, limits: quotaLimits });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'quota_exceeded');
  assert.equal(mock.calls.length, 2);

  const hanging = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  result = await runPublicReach({
    env: ON, channel: 'web', target: 'https://example.com/slow',
    fetchImpl: hanging, limits: { fetchTimeoutMs: 20, totalDeadlineMs: 100 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'timeout');

  mock = mockFetch({
    'https://api.github.com/repos/octocat/Hello-World': new Response('rate limited', {
      status: 403,
      headers: { 'retry-after': '60', 'x-ratelimit-remaining': '0' },
    }),
  });
  result = await runPublicReach({ env: { PUBLIC_REACH_ENABLED: '1' }, channel: 'github', target: 'octocat/Hello-World', fetchImpl: mock.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'http_error');
  assert.equal(result.provenance.http_status, 403);
  assert.equal(result.provenance.rate_limit['retry-after'], '60');
});

test('redaction and link sanitization never leak credentials or unsafe schemes', () => {
  assert.equal(redactPublicReachUrl('https://user:pass@example.com/p?access_token=abc&ok=1#frag'),
    'https://example.com/p?access_token=%5BREDACTED%5D&ok=1');
  assert.equal(sanitizePublicReachLink('javascript:alert(1)'), null);
  assert.equal(sanitizePublicReachLink('https://user:pass@example.com/'), null);
  assert.equal(sanitizePublicReachLink('not a url'), null);
  assert.equal(sanitizePublicReachLink('https://example.com/ok'), 'https://example.com/ok');
});

test('doctor: disabled makes no network call; enabled probes all 4 channels honestly', async () => {
  let mock = mockFetch({ '*': new Response('x') });
  let doctor = await publicReachDoctor({ env: {}, fetchImpl: mock.fetchImpl });
  assert.equal(doctor.enabled, false);
  assert.equal(doctor.healthy, false);
  assert.match(doctor.summary, /^0\/4 \(disabled/);
  assert.equal(mock.calls.length, 0);
  assert.deepEqual(Object.keys(doctor.channels), ['web', 'github', 'rss', 'youtube']);

  mock = mockFetch({
    'https://example.com/': new Response('<title>Example</title>ok'),
    'https://api.github.com/repos/octocat/Hello-World': Response.json({ full_name: 'octocat/Hello-World' }),
    'https://www.w3.org/blog/feed/': new Response('<rss><channel><title>W3C</title><item><title>Post</title><link>https://www.w3.org/blog/post</link></item></channel></rss>'),
    '*': Response.json({ title: 'Me at the zoo', provider_name: 'YouTube', type: 'video' }),
  });
  doctor = await publicReachDoctor({ env: ON, fetchImpl: mock.fetchImpl });
  assert.equal(doctor.healthy, true);
  assert.equal(doctor.summary, '4/4');
  assertGetOnly(mock.calls);

  // Enabled but empty allowlist: web/rss honestly refused, fixed-host
  // channels still pass; doctor never bypasses the allowlist.
  resetPublicReachQuotaForTests();
  doctor = await publicReachDoctor({ env: { PUBLIC_REACH_ENABLED: '1' }, fetchImpl: mock.fetchImpl });
  assert.equal(doctor.healthy, false);
  assert.equal(doctor.summary, '2/4');
  assert.equal(doctor.channels.web.status, 'allowlist_empty');
  assert.equal(doctor.channels.rss.status, 'allowlist_empty');
  assert.equal(doctor.channels.github.ok, true);
  assert.equal(doctor.channels.youtube.ok, true);
});

test('MCP bridge_public_reach is listed, mcp:read, flag-off refuses, status exposes summary', async () => {
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'reach-test-secret',
    BRIDGE_STATE: {
      getByName: () => ({
        status: async () => ({ control_mode: 'RUNNING', jobs: {}, dead_letter: 0, daemons_connected: 0 }),
        recordSecurityEvent: async () => {},
      }),
    },
  };
  const call = async (method, params) => {
    const response = await handleIngress(new Request('https://bridge.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer reach-test-secret',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), env);
    return { status: response.status, json: await response.json() };
  };
  const list = await call('tools/list');
  const tool = list.json.result.tools.find(entry => entry.name === 'bridge_public_reach');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.properties.channel.enum, ['web', 'github', 'rss', 'youtube', 'doctor']);

  const refused = await call('tools/call', { name: 'bridge_public_reach', arguments: { channel: 'github', target: 'octocat/Hello-World' } });
  const refusedValue = JSON.parse(refused.json.result.content[0].text);
  assert.equal(refusedValue.ok, false);
  assert.equal(refusedValue.error.code, 'disabled');

  const doctor = await call('tools/call', { name: 'bridge_public_reach', arguments: { channel: 'doctor' } });
  const doctorValue = JSON.parse(doctor.json.result.content[0].text);
  assert.equal(doctorValue.enabled, false);
  assert.match(doctorValue.summary, /^0\/4 \(disabled/);

  const status = await call('tools/call', { name: 'bridge_status', arguments: {} });
  const statusValue = JSON.parse(status.json.result.content[0].text);
  assert.equal(statusValue.public_reach.enabled, false);
  assert.equal(statusValue.public_reach.allowlist_count, 0);
  assert.deepEqual(statusValue.public_reach.channels, ['web', 'github', 'rss', 'youtube']);
});

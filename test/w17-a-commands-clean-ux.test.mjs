import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const { buildTelegramFastPathReply } = await import('../src/telegram-fast-path.mjs');
const {
  KNOWN_TELEGRAM_COMMANDS,
  buildTelegramHelpReply,
  resolveTelegramCommandPlane,
  resolveTelegramDispatchRoute,
} = await import('../src/telegram-command-plane.mjs');
const { renderTelegramReply, resolveTruthfulAuthorDisplay } = await import('../src/telegram-renderer.mjs');
const { TELEGRAM_QUALITY_INSTRUCTION } = await import('../src/telegram-format.mjs');
const {
  handleTelegramStickerImageVoiceIntent,
  parseMediaGenRequest,
} = await import('../src/telegram-media-gen.mjs');

test('W17-A.1: fast-path /agents passes doStatus and shows real daemon online status', () => {
  const online = buildTelegramFastPathReply('agents', {
    env: {},
    doStatus: { daemons_connected: 1 },
  });
  assert.match(online, /laptop-online: yes \(1 daemon\)/);
  assert.doesNotMatch(online, /unknown \(no DO status\)/);

  const offline = buildTelegramFastPathReply('agents', {
    env: {},
    doStatus: { daemons_connected: 0 },
  });
  assert.match(offline, /laptop-online: no \(cloud-only\)/);

  const unknown = buildTelegramFastPathReply('agents', { env: {}, doStatus: null });
  assert.match(unknown, /laptop-online: unknown \(no DO status\)/);
});

test('W17-A.2: command plane registers draw/img/voice/tts/say/council/profile/remember and routes cleanly', () => {
  for (const cmd of ['draw', 'img', 'voice', 'tts', 'say', 'profile', 'remember']) {
    assert.equal(KNOWN_TELEGRAM_COMMANDS[cmd]?.category, 'system', `missing SYSTEM_COMMANDS.${cmd}`);
  }
  assert.ok(KNOWN_TELEGRAM_COMMANDS.council, 'missing KNOWN_TELEGRAM_COMMANDS.council');

  for (const cmd of ['draw', 'img']) {
    const gatedOff = resolveTelegramCommandPlane(`/${cmd} desert sunset`, { env: {}, isOwner: true });
    assert.equal(gatedOff.handled, true);
    assert.equal(gatedOff.command, cmd);
    assert.match(gatedOff.text, /disabled|gate is off/i);

    const gatedOn = resolveTelegramCommandPlane(`/${cmd} desert sunset`, {
      env: { MEDIA_GEN_ENABLED: '1' },
      isOwner: true,
    });
    assert.equal(gatedOn, null);
  }

  for (const cmd of ['voice', 'tts', 'say']) {
    const emptyEn = resolveTelegramCommandPlane(`/${cmd}`, { arabic: false, isOwner: true });
    assert.equal(emptyEn.handled, true);
    assert.equal(emptyEn.command, cmd);
    assert.match(emptyEn.text, new RegExp(`Usage:\\s*/${cmd}\\b`));

    const emptyAr = resolveTelegramCommandPlane(`/${cmd}`, { arabic: true, isOwner: true });
    assert.equal(emptyAr.handled, true);
    assert.match(emptyAr.text, new RegExp(`/${cmd}\\b`));

    assert.equal(resolveTelegramCommandPlane(`/${cmd} Hello world`, { isOwner: true }), null);
  }

  const councilEmptyEn = resolveTelegramCommandPlane('/council', { arabic: false, isOwner: true });
  assert.equal(councilEmptyEn.handled, true);
  assert.equal(councilEmptyEn.command, 'council');
  assert.match(councilEmptyEn.text, /Usage:\s*\/council\b/);

  const councilEmptyAr = resolveTelegramCommandPlane('/council', { arabic: true, isOwner: true });
  assert.equal(councilEmptyAr.handled, true);
  assert.match(councilEmptyAr.text, /\/council\b/);

  assert.equal(resolveTelegramCommandPlane('/council compare SQLite vs Postgres', { isOwner: true }), null);

  for (const cmd of ['/profile', '/profile set lang ar', '/remember I prefer concise SI units', '/remember']) {
    assert.equal(resolveTelegramCommandPlane(cmd, { isOwner: true }), null, cmd);
  }

  for (const arabic of [false, true]) {
    for (const localExec of ['0', '1']) {
      const help = buildTelegramHelpReply({ arabic, isOwner: true, env: { LOCAL_AGENT_EXEC_ENABLED: localExec } });
      assert.match(help, /\/file/);
      assert.match(help, /\/doc/);
      assert.match(help, /24\/7/);
      assert.match(help, /Cloud Edge/);
      assert.match(help, /\/image/);
      assert.match(help, /\/draw/);
      assert.match(help, /\/img/);
      assert.match(help, /\/voice/);
      assert.match(help, /\/tts/);
      assert.match(help, /\/say/);
      assert.match(help, /\/council/);
      assert.match(help, /\/profile/);
      assert.match(help, /\/remember/);
      assert.match(help, /\/deep/);
      assert.match(help, /\/enable status/);
    }
  }
});

test('W17-A.2b: resolveTelegramDispatchRoute supports opt-in allowOfflineCloudFallback without breaking strict local default', () => {
  const env = { CODEX_ENABLED: '1', DSH_ENABLED: '1', GEMINI_API_KEY: 'fixture-gem-key' };

  const strictOffline = resolveTelegramDispatchRoute({
    effectiveText: '/codex fix tests',
    env,
    isOwner: true,
    daemonsConnected: 0,
  });
  assert.equal(strictOffline.executionPlane, 'local-daemon');
  assert.equal(strictOffline.targetAgent, 'codex');
  assert.equal(strictOffline.fallback, false);
  assert.equal(strictOffline.mode, 'code');
  assert.equal(strictOffline.offlineLocalHarnessFallback, null);

  const onlineWithFallbackFlag = resolveTelegramDispatchRoute({
    effectiveText: '/codex fix tests',
    env,
    isOwner: true,
    daemonsConnected: 1,
    allowOfflineCloudFallback: true,
  });
  assert.equal(onlineWithFallbackFlag.executionPlane, 'local-daemon');
  assert.equal(onlineWithFallbackFlag.targetAgent, 'codex');
  assert.equal(onlineWithFallbackFlag.fallback, false);
  assert.equal(onlineWithFallbackFlag.mode, 'code');
  assert.equal(onlineWithFallbackFlag.offlineLocalHarnessFallback, null);

  const offlineFallback = resolveTelegramDispatchRoute({
    effectiveText: '/codex fix tests',
    env,
    isOwner: true,
    daemonsConnected: 0,
    allowOfflineCloudFallback: true,
  });
  assert.equal(offlineFallback.executionPlane, 'cloudflare-edge');
  assert.equal(offlineFallback.targetAgent, 'llm-mesh');
  assert.equal(offlineFallback.fallback, true);
  assert.equal(offlineFallback.mode, 'code');
  assert.equal(offlineFallback.offlineLocalHarnessFallback, 'codex');
});

test('W17-A.3: renderer suppresses [superpower-mesh] and [cloud-council] while preserving all approved agent/provider tags', () => {
  for (const internalProvider of ['superpower-mesh', 'cloud-council', 'auto', 'llm-mesh', 'router', 'unknown', 'cloud-callback']) {
    assert.equal(resolveTruthfulAuthorDisplay({ targetAgent: 'llm-mesh', provider: internalProvider }), null);
    assert.equal(resolveTruthfulAuthorDisplay({ targetAgent: 'auto', provider: internalProvider }), null);
    const rendered = renderTelegramReply('Clean human answer.', { targetAgent: 'llm-mesh', provider: internalProvider });
    assert.equal(rendered.author, null);
    assert.equal(rendered.plainChunks[0], 'Clean human answer.');
  }
  assert.equal(resolveTruthfulAuthorDisplay({ author: 'superpower-mesh' }), null);
  assert.equal(resolveTruthfulAuthorDisplay({ author: 'cloud-council' }), null);

  const preserved = [
    [{ author: 'muse' }, 'Muse'],
    [{ author: 'instinct' }, 'Instinct'],
    [{ author: 'dot' }, 'dot'],
    [{ author: 'chatgpt' }, 'ChatGPT'],
    [{ provider: 'muse+instinct' }, 'Consensus'],
    [{ author: 'bridge' }, 'Bridge'],
    [{ targetAgent: 'llm-mesh', provider: 'gemini' }, 'Gemini'],
    [{ targetAgent: 'llm-mesh', provider: 'groq' }, 'Groq'],
    [{ targetAgent: 'llm-mesh', provider: 'cohere' }, 'Cohere'],
    [{ targetAgent: 'llm-mesh', provider: 'workers-ai' }, 'Workers-AI'],
    [{ targetAgent: 'llm-mesh', provider: 'deepseek' }, 'DeepSeek'],
    [{ targetAgent: 'llm-mesh', provider: 'claude' }, 'Claude'],
    [{ targetAgent: 'llm-mesh', provider: 'goose' }, 'Goose'],
    [{ targetAgent: 'llm-mesh', provider: 'codex' }, 'Codex'],
    [{ targetAgent: 'llm-mesh', provider: 'antigravity' }, 'Antigravity'],
  ];
  for (const [opts, expectedTag] of preserved) {
    assert.equal(resolveTruthfulAuthorDisplay(opts), expectedTag);
    const out = renderTelegramReply('Verified output.', opts);
    assert.match(out.plainChunks[0], new RegExp(`^\\[${expectedTag}\\]\\nVerified output\\.$`));
  }
});

test('W17-A.4: telegram-format documents bot capabilities and stays within 229L / 12947B LF ratchet', () => {
  for (const token of ['/image', '/draw', '/voice', '/tts', '/file', '/doc', '/council', '/deep', '/profile', '/remember', '19.5 MiB']) {
    assert.ok(TELEGRAM_QUALITY_INSTRUCTION.includes(token), `TELEGRAM_QUALITY_INSTRUCTION missing ${token}`);
  }
  assert.match(TELEGRAM_QUALITY_INSTRUCTION, /never falsely claim/i);

  const raw = readFileSync(new URL('../src/telegram-format.mjs', import.meta.url));
  const lfText = raw.toString('utf8').replace(/\r\n/g, '\n');
  const lfBytes = Buffer.byteLength(lfText, 'utf8');
  const lfLines = lfText.split('\n').length - 1;
  assert.ok(lfLines <= 229, `src/telegram-format.mjs LF lines ${lfLines} > 229`);
  assert.ok(lfBytes <= 12947, `src/telegram-format.mjs LF bytes ${lfBytes} > 12947`);
});

test('W17-A.5: Egyptian Arabic image/video/voice matching and negation/pure-question guards', async () => {
  const positiveImage = [
    'ارسملي قطة',
    'اعملي صورة بحر',
    'اعملي صوره بحر',
    'اعمللي صورة قمر',
    'صمملي صورة شعار',
    'ولدلي صورة صحراء',
    'ولّدلي صوره جبل',
    'انشئلي صورة نيل',
    'أنشئلي صوره شمس',
    'عايز صورة أسد',
    'عايز صوره لقطه',
    'عاوز صوره طبيعه',
    'هاتلي صورة عربية',
    'هاتلي صوره غروب',
  ];
  for (const text of positiveImage) {
    const parsed = parseMediaGenRequest(text);
    assert.equal(parsed?.kind, 'image', `expected image for "${text}"`);
  }

  assert.equal(parseMediaGenRequest('اعملي فيديو عن مصر')?.kind, 'video');
  assert.equal(parseMediaGenRequest('عايز فيديو عن الفضاء')?.kind, 'video');

  const negationsAndQuestions = [
    'لا ترسم قطة',
    'لا ترسم صورة',
    'مش عايز صورة',
    'مش عايز صوره',
    'بلاش صورة',
    'بلاش صوره',
    "don't draw a cat",
    'do not draw an image of a sunset',
    'how to draw?',
    'how to draw an image?',
    'ازاي ارسم؟',
    'إزاي أرسم',
    'إزاي أرسم صورة؟',
  ];
  for (const text of negationsAndQuestions) {
    assert.equal(parseMediaGenRequest(text), null, `parseMediaGenRequest must reject "${text}"`);
  }

  const multiparts = [];
  const deps = {
    async sendReply() { return true; },
    async sendMultipart(_env, method, _fields, _field, _bytes, filename) {
      multiparts.push({ method, filename });
      return true;
    },
  };

  for (const text of ['ارسملي قطة', 'عايز صوره قمر', 'هاتلي صورة نيل', 'صمملي صورة شعار', 'اعمللي صوره بحر']) {
    const imgRes = await handleTelegramStickerImageVoiceIntent({
      text,
      env: { AI: { run: async () => new Uint8Array([1, 2, 3]) } },
      chatId: 101,
      deps,
      generateFreeImage: async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png', provider: 'mock-img' }),
    });
    assert.equal(imgRes.handled, true, `expected image intent handled for "${text}"`);
    assert.equal(imgRes.kind, 'photo');
  }

  const spoken = [];
  for (const [text, expectedSpeech] of [
    ['فويس: صباح الخير', 'صباح الخير'],
    ['انطق: أهلاً يا صديقي', 'أهلاً يا صديقي'],
    ['قول بصوت: الجو جميل النهارده', 'الجو جميل النهارده'],
    ['ابعتلي رساله صوتيه: السلام عليكم', 'السلام عليكم'],
  ]) {
    const vRes = await handleTelegramStickerImageVoiceIntent({
      text,
      env: { GEMINI_API_KEY: 'fixture-gem-key' },
      chatId: 101,
      arabic: true,
      deps,
      generateFreeSpeech: async ({ text: speechText }) => {
        spoken.push(speechText);
        return { ok: true, bytes: new Uint8Array([82, 73, 70, 70]), contentType: 'audio/wav', provider: 'mock-tts' };
      },
    });
    assert.equal(vRes.handled, true, `expected voice intent handled for "${text}"`);
    assert.equal(vRes.kind, 'voice');
    assert.equal(spoken.at(-1), expectedSpeech);
  }

  for (const blockedText of negationsAndQuestions) {
    const res = await handleTelegramStickerImageVoiceIntent({
      text: blockedText,
      env: { AI: { run: async () => new Uint8Array([1]) }, GEMINI_API_KEY: 'fixture-gem-key' },
      chatId: 101,
      deps,
      generateFreeImage: async () => { throw new Error(`must not generate image for "${blockedText}"`); },
      generateFreeSpeech: async () => { throw new Error(`must not generate speech for "${blockedText}"`); },
    });
    assert.equal(res.handled, false, `must not trigger generation for "${blockedText}"`);
  }
});

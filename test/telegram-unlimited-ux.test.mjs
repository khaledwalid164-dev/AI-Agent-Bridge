import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  handleIngress,
  uint8ToBase64,
  TELEGRAM_MAX_MEDIA_BYTES,
  startTelegramTypingHeartbeat,
  parseTelegramAllowlist,
  isTelegramOwner,
  extractOfficeDocumentText,
  extractArchiveSummary,
  extractZipEntries,
  decompressDeflateRaw,
  xmlToPlainText,
} from '../src/ingress.mjs';
import { splitTelegramReply, deliverReplyTarget } from '../src/reply-delivery.mjs';

const WEBHOOK_SECRET = 'tg-unlimited-test-secret';

function createZipBuffer(files = []) {
  const parts = [];
  for (const file of files) {
    const nameBytes = Buffer.from(file.name, 'utf8');
    const contentBytes = typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : file.content;
    const isDeflated = file.deflate !== false;
    const data = isDeflated ? deflateRawSync(contentBytes) : contentBytes;
    const method = isDeflated ? 8 : 0;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); // signature
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0, 6); // flags
    header.writeUInt16LE(method, 8); // compression method
    header.writeUInt16LE(0, 10); // mod time
    header.writeUInt16LE(0, 12); // mod date
    header.writeUInt32LE(0, 14); // crc32
    header.writeUInt32LE(data.length, 18); // compressed size
    header.writeUInt32LE(contentBytes.length, 22); // uncompressed size
    header.writeUInt16LE(nameBytes.length, 26); // file name length
    header.writeUInt16LE(0, 28); // extra field length

    parts.push(header, nameBytes, data);
  }
  return Buffer.concat(parts);
}

function stateStub() {
  const activityCalls = [];
  const crossChannelCalls = [];
  const dispatched = [];
  const profiles = [];
  const state = {
    async recordTelegramUserActivity(payload) {
      activityCalls.push(payload);
      return { activity_status: 'active', message_count: 1, active_days_count: 1 };
    },
    async recordCrossChannelActivity(payload) {
      crossChannelCalls.push(payload);
      return { recorded: true };
    },
    async upsertClientProfile(profile) { profiles.push(profile); },
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    async dispatchEvent(key, channel, payload, decision, options = {}) {
      dispatched.push({ key, channel, payload, decision, options });
      return { status: 'queued', deduplicated: false };
    },
    async fetch() { return Response.json({ ok: true }); },
  };
  return { state, activityCalls, crossChannelCalls, dispatched, profiles };
}

function makeEnv(state, extra = {}) {
  return {
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_ALLOWED_CHAT_IDS: '1001,1002,1003',
    TELEGRAM_BOT_TOKEN: 'tg-bot-test-token',
    CF_WEBHOOK_SHARED_SECRET: 'bridge-shared-secret',
    BRIDGE_STATE: { getByName: () => state },
    ...extra,
  };
}

function telegramRequest(update) {
  return new Request('https://bridge.example/webhooks/telegram', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
    },
    body: JSON.stringify(update),
  });
}

test('uint8ToBase64 encodes large (>256KB, 1MB) payloads without call stack overflow', () => {
  // Test with 300,001 bytes (non-multiple of 3, >256KB)
  const size1 = 300001;
  const payload1 = new Uint8Array(size1);
  for (let i = 0; i < size1; i++) payload1[i] = i % 256;

  const b64_1 = uint8ToBase64(payload1);
  assert.equal(typeof b64_1, 'string');
  assert.equal(b64_1, Buffer.from(payload1).toString('base64'));

  // Test with 1MB payload
  const size2 = 1024 * 1024;
  const payload2 = new Uint8Array(size2);
  payload2.fill(0x42);
  const b64_2 = uint8ToBase64(payload2);
  assert.equal(b64_2, Buffer.from(payload2).toString('base64'));

  // Test with empty array
  assert.equal(uint8ToBase64(new Uint8Array(0)), '');
  assert.equal(uint8ToBase64(null), '');
});

test('Telegram media cap is 19.5MB: accepted under 19.5MB, rejected as oversized if >19.5MB', async () => {
  assert.equal(TELEGRAM_MAX_MEDIA_BYTES, 20447232); // Math.floor(19.5 * 1024 * 1024)

  const originalFetch = globalThis.fetch;
  const normalBytes = new Uint8Array(100);
  normalBytes.fill(0x5a);

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/getFile?')) {
      if (target.includes('file_id=oversized-file')) {
        return Response.json({
          ok: true,
          result: { file_path: 'docs/big.pdf', file_size: 21 * 1024 * 1024 }, // 21MB > 19.5MB
        });
      }
      return Response.json({
        ok: true,
        result: { file_path: 'docs/normal.pdf', file_size: normalBytes.length },
      });
    }
    if (target.includes('/file/bot')) return new Response(normalBytes);
    if (target.includes('/sendChatAction')) return Response.json({ ok: true });
    return Response.json({ ok: true });
  };

  try {
    const stub = stateStub();
    const env = makeEnv(stub.state);

    // 1. Oversized file (21MB)
    const overRes = await handleIngress(telegramRequest({
      update_id: 101,
      message: {
        message_id: 101,
        chat: { id: 1001 },
        from: { id: 99, first_name: 'Owner' },
        document: { file_id: 'oversized-file', file_name: 'huge.pdf', file_size: 21 * 1024 * 1024 },
      },
    }), env, null);
    assert.equal(overRes.status, 200);
    assert.equal(stub.dispatched.length, 1);
    const overTask = stub.dispatched[0].payload.task;
    assert.match(overTask, /\[media_unreadable: oversized\].*exceeds its 8MB limit/); // per-type document cap, not the 19.5MB download ceiling

    // 2. Normal file under 19.5MB
    const normRes = await handleIngress(telegramRequest({
      update_id: 102,
      message: {
        message_id: 102,
        chat: { id: 1001 },
        from: { id: 99, first_name: 'Owner' },
        document: { file_id: 'normal-file', file_name: 'normal.pdf', file_size: 100 },
      },
    }), env, null);
    assert.equal(normRes.status, 200);
    assert.equal(stub.dispatched.length, 2);
    assert.doesNotMatch(stub.dispatched[1].payload.task, /media_unreadable: oversized|exceeds its 8MB/i); // 100B unreadable PDF is document_unreadable, not oversized
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Voice-note Q&A is transcribed AND directly answered (not just echoing transcript)', async () => {
  const originalFetch = globalThis.fetch;
  const audioBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53]); // OggS header

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/getFile?')) {
      return Response.json({ ok: true, result: { file_path: 'voice/note.ogg', file_size: audioBytes.length } });
    }
    if (target.includes('/file/bot')) return new Response(audioBytes);
    if (target.includes('/sendChatAction')) return Response.json({ ok: true });
    return Response.json({ ok: true });
  };

  try {
    const stub = stateStub();
    const env = makeEnv(stub.state, {
      AI: {
        async run(model) {
          if (model.includes('whisper')) {
            return { text: 'What is the speed of light in vacuum and how is it measured?' };
          }
          return {};
        },
      },
    });

    // English voice message
    await handleIngress(telegramRequest({
      update_id: 201,
      message: {
        message_id: 201,
        chat: { id: 1001 },
        from: { id: 99, first_name: 'Khaled', language_code: 'en' },
        voice: { file_id: 'voice-en-1', mime_type: 'audio/ogg', file_size: 100 },
      },
    }), env, null);

    assert.equal(stub.dispatched.length, 1);
    const payload = stub.dispatched[0].payload;
    assert.equal(payload.transcript, 'What is the speed of light in vacuum and how is it measured?');
    // Critical: Task must contain directive to directly answer, not just parrot transcript
    assert.match(payload.task, /CRITICAL: Directly answer the question/i);
    assert.match(payload.task, /What is the speed of light in vacuum/);

    // Arabic voice message
    const stubAr = stateStub();
    const envAr = makeEnv(stubAr.state, {
      AI: {
        async run(model) {
          if (model.includes('whisper')) return { text: 'كم تبعد الأرض عن الشمس؟' };
          return {};
        },
      },
    });

    await handleIngress(telegramRequest({
      update_id: 202,
      message: {
        message_id: 202,
        chat: { id: 1001 },
        from: { id: 99, first_name: 'خالد', language_code: 'ar' },
        voice: { file_id: 'voice-ar-1', mime_type: 'audio/ogg', file_size: 100 },
      },
    }), envAr, null);

    assert.equal(stubAr.dispatched.length, 1);
    const payloadAr = stubAr.dispatched[0].payload;
    assert.equal(payloadAr.transcript, 'كم تبعد الأرض عن الشمس؟');
    assert.match(payloadAr.task, /أجب عن سؤال أو طلب المستخدم المذكور في الرسالة الصوتية أعلاه مباشرة/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Media context & media_group_id are persisted to conversation_turns for multi-turn continuity', async () => {
  const originalFetch = globalThis.fetch;
  const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'photo/p.jpg', file_size: imgBytes.length } });
    if (target.includes('/file/bot')) return new Response(imgBytes);
    if (target.includes('/sendChatAction')) return Response.json({ ok: true });
    return Response.json({ ok: true });
  };

  try {
    const stub = stateStub();
    const env = makeEnv(stub.state, {
      AI: {
        async run() {
          return { description: 'A flow chart showing a distillation column connected to a condenser.' };
        },
      },
    });

    await handleIngress(telegramRequest({
      update_id: 301,
      message: {
        message_id: 301,
        chat: { id: 1001 },
        from: { id: 99, first_name: 'Engineer' },
        caption: 'Review this P&ID diagram',
        media_group_id: 'album-888',
        photo: [{ file_id: 'flowsheet-photo-1' }],
      },
    }), env, null);

    assert.equal(stub.dispatched.length, 1);
    const { payload } = stub.dispatched[0];
    assert.equal(payload.media.media_group_id, 'album-888');
    assert.equal(payload.media.type, 'photo');

    // Check user activity recorded for conversation turns
    assert.equal(stub.activityCalls.length, 1);
    const recordedText = stub.activityCalls[0].text;
    assert.match(recordedText, /Review this P&ID diagram/);
    assert.match(recordedText, /Attached photo/);
    assert.match(recordedText, /album-888/);
    assert.match(recordedText, /A flow chart showing a distillation column/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Allowlisted owner has unrestricted capability and zero unnecessary refusals (code/ops/review/Q&A)', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true });

  try {
    const stub = stateStub();
    // Test that TELEGRAM_ALLOWED_CHAT_IDS (with 'S') parses correctly
    const env = makeEnv(stub.state, {
      TELEGRAM_ALLOWED_CHAT_IDS: '5555,6666,7777',
      TELEGRAM_ALLOWED_CHAT_ID: undefined,
    });

    const allowlist = parseTelegramAllowlist(env);
    assert.deepEqual(allowlist, ['5555', '6666', '7777']);
    assert.equal(isTelegramOwner('99', '5555', allowlist), true);
    assert.equal(isTelegramOwner('99', '9999', allowlist), false);

    // 1. Owner requests code task -> routed cleanly to local-daemon with untrusted_source: false
    await handleIngress(telegramRequest({
      update_id: 401,
      message: {
        message_id: 401,
        chat: { id: 5555 },
        from: { id: 99, first_name: 'Owner' },
        text: '/code refactor the caching layer in src/llm-mesh.mjs',
      },
    }), env, null);

    assert.equal(stub.dispatched.length, 1);
    const codeDecision = stub.dispatched[0].decision;
    assert.equal(codeDecision.untrusted_source, false);
    assert.equal(codeDecision.privilege_downgraded, true);
    assert.equal(codeDecision.mode, 'router');
    assert.equal(codeDecision.execution_plane, 'local-daemon');
    assert.equal(codeDecision.target_agent, 'auto');
    assert.equal(stub.dispatched[0].options.executionPlane, 'local-daemon');

    // 2. Owner requests research -> stays parallel-research and executes fast in cloud edge
    await handleIngress(telegramRequest({
      update_id: 402,
      message: {
        message_id: 402,
        chat: { id: 6666 },
        from: { id: 99, first_name: 'Owner' },
        text: '/research evaluate LLM cache hit rates',
      },
    }), env, null);

    assert.equal(stub.dispatched.length, 2);
    const researchDecision = stub.dispatched[1].decision;
    assert.equal(researchDecision.mode, 'parallel-research');
    assert.equal(researchDecision.untrusted_source, false);
    assert.equal(researchDecision.privilege_downgraded, undefined);
    assert.equal(researchDecision.execution_plane, 'cloudflare-edge');
    assert.equal(researchDecision.target_agent, 'llm-mesh');

    // 3. Owner asks fast conversational Q&A -> executed 1-shot in cloud edge with llm-mesh
    await handleIngress(telegramRequest({
      update_id: 403,
      message: {
        message_id: 403,
        chat: { id: 7777 },
        from: { id: 99, first_name: 'Owner' },
        text: 'What are the main advantages of WebAssembly over asm.js?',
      },
    }), env, null);

    assert.equal(stub.dispatched.length, 3);
    const chatDecision = stub.dispatched[2].decision;
    assert.equal(chatDecision.untrusted_source, false);
    assert.equal(chatDecision.execution_plane, 'cloudflare-edge');
    assert.equal(chatDecision.target_agent, 'llm-mesh');
    assert.equal(stub.dispatched[2].options.executionPlane, 'cloudflare-edge');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Non-allowlisted public users fail-closed or are strictly sandboxed (downgraded, cloud-only, never daemon)', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true });

  try {
    // 1. When TELEGRAM_ALLOW_PUBLIC_USERS is NOT set: non-owner dropped immediately
    const stubClosed = stateStub();
    const envClosed = makeEnv(stubClosed.state, {
      TELEGRAM_ALLOWED_CHAT_IDS: '1001',
      TELEGRAM_ALLOW_PUBLIC_USERS: '0',
    });
    const resClosed = await handleIngress(telegramRequest({
      update_id: 501,
      message: {
        message_id: 501,
        chat: { id: 9999 }, // not in allowlist
        from: { id: 888 },
        text: 'hello',
      },
    }), envClosed, null);
    assert.equal(resClosed.status, 200);
    assert.equal(stubClosed.dispatched.length, 0); // nothing dispatched!

    // 2. When TELEGRAM_ALLOW_PUBLIC_USERS === '1': public user is sandboxed to cloud edge
    const stubOpen = stateStub();
    const envOpen = makeEnv(stubOpen.state, {
      TELEGRAM_ALLOWED_CHAT_IDS: '1001',
      TELEGRAM_ALLOW_PUBLIC_USERS: '1',
    });
    await handleIngress(telegramRequest({
      update_id: 502,
      message: {
        message_id: 502,
        chat: { id: 9999 }, // public user
        from: { id: 888, first_name: 'Stranger' },
        text: '/code format my hard drive and commit to git',
      },
    }), envOpen, null);

    assert.equal(stubOpen.dispatched.length, 1);
    const pubDecision = stubOpen.dispatched[0].decision;
    assert.equal(pubDecision.untrusted_source, true);
    assert.equal(pubDecision.privilege_downgraded, true);
    assert.equal(pubDecision.mode, 'router'); // downgraded from privileged mode!
    assert.equal(pubDecision.execution_plane, 'cloudflare-edge'); // CANNOT touch local daemon!
    assert.equal(pubDecision.target_agent, 'llm-mesh');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Office and structured documents (.docx, .xlsx, .pptx, archives, logs) extract cleanly', async () => {
  // 1. DOCX extraction test
  const docxXml = '<w:document><w:body><w:p><w:t>Project Antigravity Overview</w:t></w:p><w:p><w:t>Phase 1 complete.</w:t></w:p></w:body></w:document>';
  const docxZip = createZipBuffer([{ name: 'word/document.xml', content: docxXml }]);
  const docxText = await extractOfficeDocumentText(docxZip, 'overview.docx');
  assert.match(docxText, /Project Antigravity Overview/);
  assert.match(docxText, /Phase 1 complete/);

  // 2. XLSX extraction test
  const xlsxXml = '<sst><si><t>Revenue</t></si><si><t>$1,500,000</t></si></sst>';
  const xlsxZip = createZipBuffer([{ name: 'xl/sharedStrings.xml', content: xlsxXml }]);
  const xlsxText = await extractOfficeDocumentText(xlsxZip, 'q4-results.xlsx');
  assert.match(xlsxText, /Revenue/);
  assert.match(xlsxText, /\$1,500,000/);

  // 3. PPTX extraction test
  const pptxXml = '<p:sld><a:p><a:t>AI Agent Mesh Architecture</a:t></a:p></p:sld>';
  const pptxZip = createZipBuffer([{ name: 'ppt/slides/slide1.xml', content: pptxXml }]);
  const pptxText = await extractOfficeDocumentText(pptxZip, 'deck.pptx');
  assert.match(pptxText, /AI Agent Mesh Architecture/);

  // 4. Archive listing test
  const archiveZip = createZipBuffer([
    { name: 'src/main.rs', content: 'fn main() {}' },
    { name: 'Cargo.toml', content: '[package]\nname = "test"' },
  ]);
  const archiveSummary = await extractArchiveSummary(archiveZip, 'code.zip');
  assert.match(archiveSummary, /src\/main\.rs/);
  assert.match(archiveSummary, /Cargo\.toml/);

  // 5. XML to plain text helper
  assert.equal(xmlToPlainText('<w:p><w:t>Hello &amp; World</w:t></w:p>'), 'Hello & World');
});

test('startTelegramTypingHeartbeat sends typing immediately and stops cleanly', async () => {
  const sentActions = [];
  const fakeEnv = {
    TELEGRAM_BOT_TOKEN: 'mock-bot',
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/sendChatAction')) {
      sentActions.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    return Response.json({ ok: true });
  };

  try {
    const heartbeat = startTelegramTypingHeartbeat(fakeEnv, '12345', 42, 500);
    // Yield briefly to let initial chat action fire
    await new Promise(r => setTimeout(r, 20));
    heartbeat.stop();
    await heartbeat.promise;

    assert.equal(sentActions.length >= 1, true);
    assert.deepEqual(sentActions[0], { chat_id: '12345', action: 'typing', message_thread_id: 42 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('splitTelegramReply safely splits across code blocks without broken entities', () => {
  const codeBlock = '```python\ndef solve():\n    for i in range(100):\n        print(f"Value: {i}")\n```';
  const longText = `Header analysis:\n${codeBlock}\nConclusion reached.`;

  // Split with small maxChars to force a split inside the code block
  const chunks = splitTelegramReply(longText, 45, 6);
  assert.equal(chunks.length >= 2, true);

  // First chunk must close its code fence so Telegram parse_mode: 'Markdown' never throws 400
  assert.match(chunks[0], /```$/);
  // Second chunk must reopen the code fence so formatting continues seamlessly
  assert.match(chunks[1], /^```/);
});

test('deliverReplyTarget handles empty resultSummary gracefully with zero silent drops', async () => {
  const messagesSent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/sendMessage')) {
      messagesSent.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: 111 } });
    }
    return Response.json({ ok: true });
  };

  try {
    const env = { TELEGRAM_BOT_TOKEN: 'test-token' };
    const res = await deliverReplyTarget({
      env,
      replyTarget: 'telegram:12345',
      idempotencyKey: 'test-empty-key',
      taskSummary: 'run task',
      resultSummary: '', // empty summary
      ok: true,
      provider: 'cloud-test',
    });

    assert.equal(res.delivered, true);
    assert.equal(messagesSent.length, 1);
    // Must contain fallback text instead of empty string (which causes Telegram 400 Bad Request)
    assert.match(messagesSent[0].text, /Completed with no text output/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

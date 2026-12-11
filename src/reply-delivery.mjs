import { assertPublicUrl, hmacSha256Hex, redactSensitiveText, safeFetch } from './security.mjs';

export function envSecrets(env) {
  return Object.entries(env ?? {})
    .filter(([name, value]) => /SECRET|TOKEN|API_KEY|DISPATCH_KEY|PIN|PRIVATE_JWK/i.test(name) && typeof value === 'string')
    .map(([, value]) => value);
}

export function validateReplyTarget(replyTarget) {
  if (replyTarget === undefined || replyTarget === null || replyTarget === '') return null;
  if (typeof replyTarget !== 'string') throw new Error('reply_target must be a string');
  const trimmed = replyTarget.trim();
  if (/^https?:/i.test(trimmed)) return assertPublicUrl(trimmed);
  if (/^(slack:[A-Za-z0-9]+(:\d+\.\d+)?|notion:[A-Za-z0-9-]+|linear:[A-Za-z0-9-]+|telegram:-?\d+(?::\d+)?(?::\d+)?|(?:email|outlook|gmail):[^\s@]+@[^\s@]+|\d+\.\d+)$/i.test(trimmed)) {
    return trimmed;
  }
  throw new Error('Invalid reply_target format');
}

export async function deliverEmailDigestWebhook({ env, replyTarget = null, idempotencyKey, taskSummary, resultSummary, ok, provider, jobStatus = null }) {
  if (!env.EMAIL_OUTBOUND_WEBHOOK_URL) return { delivered: false, channel: 'email', error: 'missing_webhook_url' };
  let webhookUrl;
  try {
    webhookUrl = assertPublicUrl(env.EMAIL_OUTBOUND_WEBHOOK_URL);
  } catch {
    return { delivered: false, channel: 'email', error: 'invalid_webhook_url' };
  }

  const statusTag = jobStatus === 'retry_wait' ? 'retry scheduled' : ok ? 'succeeded' : 'failed';
  const payload = {
    idempotency_key: idempotencyKey,
    reply_target: replyTarget,
    status: statusTag,
    provider,
    task: taskSummary,
    summary: resultSummary,
    timestamp: new Date().toISOString(),
  };
  const serialized = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const hmacSecret = env.EMAIL_WEBHOOK_SECRET || env.CF_HMAC_SECRET || '';
  const headers = { 'content-type': 'application/json' };
  if (hmacSecret) {
    const signature = await hmacSha256Hex(hmacSecret, `${ts}.${serialized}`);
    headers['x-bridge-timestamp'] = ts;
    headers['x-bridge-signature'] = signature;
  }

  try {
    const res = await safeFetch(webhookUrl, {
      method: 'POST',
      headers,
      body: serialized,
    });
    return { delivered: res.ok, channel: 'email', status: res.status };
  } catch {
    return { delivered: false, channel: 'email' };
  }
}

export async function deliverReplyTarget({ env, replyTarget, idempotencyKey, taskSummary, resultSummary, ok, provider, jobStatus = null, body = {}, secrets = [], state = null }) {
  const statusTag = jobStatus === 'retry_wait' ? 'retry scheduled' : ok ? 'succeeded' : 'failed';

  if (env.EMAIL_OUTBOUND_WEBHOOK_URL && replyTarget != null && /^(?:email|outlook|gmail):/i.test(replyTarget)) {
    const emailStatus = await deliverEmailDigestWebhook({ env, replyTarget, idempotencyKey, taskSummary, resultSummary, ok, provider, jobStatus });
    return { ...emailStatus, channel: 'email' };
  }
  
  if (replyTarget && /^https:/i.test(replyTarget)) {
    try {
      const res = await safeFetch(replyTarget, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotency_key: idempotencyKey, status: statusTag, provider, task: taskSummary, summary: resultSummary }),
      });
      return { delivered: res.ok, channel: 'webhook', status: res.status };
    } catch {
      return { delivered: false, channel: 'webhook' };
    }
  }
  if (/^(?:email|outlook|gmail):/i.test(replyTarget ?? '')) {
    const auditProvider = /outlook/i.test(replyTarget) ? 'outlook' : 'gmail';
    const record = delivered => {
      try { state?.recordHopTelemetry?.(String(idempotencyKey || '').slice(0, 160), 'email_reply_delivery', { agent: auditProvider, status: delivered ? 'delivered' : 'failed', source: 'email', extra: { provider: auditProvider } }); } catch {}
    };
    if (!env.INSTINCT_EMAIL_WEBHOOK) { record(false); return { delivered: false, channel: 'email', provider: auditProvider, error: 'unconfigured' }; }
    try {
      const endpoint = assertPublicUrl(env.INSTINCT_EMAIL_WEBHOOK);
      const serialized = JSON.stringify({ reply_target: replyTarget.replace(/^(?:email|outlook|gmail):/i, '').slice(0, 256), idempotency_key: String(idempotencyKey || '').slice(0,160), status: statusTag, task: redactSensitiveText(taskSummary, secrets, 180), summary: redactSensitiveText(resultSummary, secrets, 4000), provider: auditProvider });
      const headers = { 'content-type': 'application/json' };
      const hmacSecret = String(env.CF_HMAC_SECRET || env.CF_WEBHOOK_SHARED_SECRET || '').trim();
      if (hmacSecret) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        headers['x-bridge-timestamp'] = timestamp;
        headers['x-bridge-signature'] = await hmacSha256Hex(hmacSecret, `${timestamp}.${serialized}`);
      }
      const res = await safeFetch(endpoint, { method: 'POST', headers, body: serialized });
      record(res.ok);
      return { delivered: res.ok, channel: 'email', provider: auditProvider, status: res.status };
    } catch { record(false); return { delivered: false, channel: 'email', provider: auditProvider, error: 'delivery_failed' }; }
  }
  if (replyTarget?.startsWith('notion:')) {
    if (!env.NOTION_TOKEN) return { delivered: false, channel: 'notion', error: 'missing_token' };
    const pageId = replyTarget.slice('notion:'.length);
    try {
      const res = await fetch('https://api.notion.com/v1/comments', {
        method: 'POST',
        redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { authorization: `Bearer ${env.NOTION_TOKEN}`, 'notion-version': '2022-06-28', 'content-type': 'application/json' },
        body: JSON.stringify({ parent: { page_id: pageId }, rich_text: [{ type: 'text', text: { content: `[Bridge ${statusTag}] ${taskSummary}\n${resultSummary}`.slice(0, 1800) } }] }),
      });
      return { delivered: res.ok, channel: 'notion' };
    } catch {
      return { delivered: false, channel: 'notion' };
    }
  }
  if (replyTarget?.startsWith('linear:')) {
    if (!env.LINEAR_API_KEY) return { delivered: false, channel: 'linear', error: 'missing_token' };
    const issueId = replyTarget.slice('linear:'.length);
    try {
      const res = await fetch('https://api.linear.app/graphql', {
        method: 'POST',
        redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { authorization: env.LINEAR_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'mutation($issueId:String!,$body:String!){commentCreate(input:{issueId:$issueId,body:$body}){success}}', variables: { issueId, body: `[Bridge ${statusTag}] ${taskSummary}\n\n${resultSummary}` } }),
      });
      const result = res.ok ? await res.json() : null;
      return { delivered: result?.data?.commentCreate?.success === true && !result.errors?.length, channel: 'linear' };
    } catch {
      return { delivered: false, channel: 'linear' };
    }
  }
  const trimmedTarget = typeof replyTarget === 'string' ? replyTarget.trim() : '';
  if (/^telegram:/i.test(trimmedTarget)) {
    if (!env.TELEGRAM_BOT_TOKEN) return { delivered: false, channel: 'telegram', error: 'missing_token' };
    const [, chatId, messagePart, threadPart] = trimmedTarget.match(/^telegram:(-?\d+)(?::(\d+))?(?::(\d+))?$/i) ?? [];
    const messageId = messagePart || null;
    const threadId = threadPart || null;
    if (!chatId || !/^-?\d+$/.test(chatId)) return { delivered: false, channel: 'telegram', error: 'invalid_chat_id' };
    try {
      if (ok && body?.media_reply && ['photo', 'sticker', 'voice', 'video', 'document'].includes(body.media_reply.kind)) {
        const mediaResult = await sendTelegramMedia(env, chatId, body.media_reply, threadId, messageId, body.media_reply.caption ?? resultSummary);
        if (mediaResult.delivered) return { delivered: true, channel: 'telegram', media: body.media_reply.kind };
      }
      // Telegram replies contain the outcome and answer, not a repeated copy of the prompt.
      const chunks = splitTelegramReply(`[Bridge ${statusTag}]\n${resultSummary}`);
      const initialParseMode = body?.parse_mode || body?.options?.parse_mode || null;
      for (let index = 0; index < chunks.length; index++) {
        const text = chunks[index];
        let currentPayload = {
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
          ...(threadId ? { message_thread_id: Number(threadId) } : {}),
          ...(index === 0 && messageId ? {
            reply_to_message_id: Number(messageId),
            allow_sending_without_reply: true,
          } : {}),
          ...(initialParseMode ? { parse_mode: initialParseMode } : {}),
        };

        let telegramRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(currentPayload),
          signal: AbortSignal.timeout(8000),
        });
        let telegramJson = await telegramRes.json().catch(() => ({}));

        // Fallback 1: parse_mode failure (e.g. can't parse entities / formatting error)
        if ((!telegramRes.ok || telegramJson?.ok !== true) && currentPayload.parse_mode) {
          delete currentPayload.parse_mode;
          telegramRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(currentPayload),
            signal: AbortSignal.timeout(8000),
          });
          telegramJson = await telegramRes.json().catch(() => ({}));
        }

        // Fallback 2: reply_to_message_id failure (e.g. message to be replied not found / deleted / synthetic)
        if ((!telegramRes.ok || telegramJson?.ok !== true) && currentPayload.reply_to_message_id != null) {
          delete currentPayload.reply_to_message_id;
          delete currentPayload.allow_sending_without_reply;
          telegramRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(currentPayload),
            signal: AbortSignal.timeout(8000),
          });
          telegramJson = await telegramRes.json().catch(() => ({}));
        }

        // Fallback 3: message_thread_id failure (e.g. message thread not found)
        if ((!telegramRes.ok || telegramJson?.ok !== true) && currentPayload.message_thread_id != null) {
          delete currentPayload.message_thread_id;
          telegramRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(currentPayload),
            signal: AbortSignal.timeout(8000),
          });
          telegramJson = await telegramRes.json().catch(() => ({}));
        }

        if (!telegramRes.ok || telegramJson?.ok !== true) {
          return { delivered: false, channel: 'telegram', chunks_sent: index };
        }
      }
      return { delivered: true, channel: 'telegram' };
    } catch {
      return { delivered: false, channel: 'telegram' };
    }
  }
  if (env.SLACK_BOT_TOKEN && (ok || replyTarget?.startsWith('slack:') || /^\d+\.\d+$/.test(replyTarget ?? ''))) {
    let channel = env.SLACK_CHANNEL_ID || 'C0CML04BXS6';
    let threadTs;
    if (replyTarget?.startsWith('slack:')) {
      const [, ch, ts] = replyTarget.split(':');
      if (ch) channel = ch;
      if (ts) threadTs = ts;
    } else if (replyTarget && /^\d+\.\d+$/.test(replyTarget)) {
      threadTs = replyTarget;
    }
    try {
      const slackRes = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          channel,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          text: ok
            ? `Bridge task: ${taskSummary}\nResult: ${resultSummary}`
            : `[Bridge ${jobStatus === 'retry_wait' ? 'retry scheduled' : 'failed'}] ${taskSummary}\n${resultSummary}`,
        }),
        signal: AbortSignal.timeout(8000),
      });
      const slackJson = await slackRes.json().catch(() => ({}));
      return { delivered: Boolean(slackRes.ok && slackJson?.ok === true), channel: 'slack' };
    } catch {
      return { delivered: false, channel: 'slack' };
    }
  }
  return { delivered: false, channel: null };
}

export async function sendTelegramMedia(env, chatId, mediaResult, threadId = null, replyToMessageId = null, caption = '') {
  const methods = { photo: 'sendPhoto', sticker: 'sendSticker', voice: 'sendVoice', video: 'sendVideo', document: 'sendDocument' };
  const kind = mediaResult?.kind;
  if (!methods[kind] || !env?.TELEGRAM_BOT_TOKEN || !/^-?\d+$/.test(String(chatId))) return { delivered: false, error: 'invalid_media' };
  const field = kind === 'photo' ? 'photo' : kind;
  const payload = { chat_id: String(chatId), ...(threadId ? { message_thread_id: Number(threadId) } : {}), ...(replyToMessageId ? { reply_to_message_id: Number(replyToMessageId), allow_sending_without_reply: true } : {}) };
  let init;
  if (mediaResult.bytes instanceof Uint8Array || mediaResult.bytes instanceof ArrayBuffer) {
    const bytes = mediaResult.bytes instanceof Uint8Array ? mediaResult.bytes : new Uint8Array(mediaResult.bytes);
    if (bytes.byteLength > 20 * 1024 * 1024) return { delivered: false, error: 'media_too_large' };
    const form = new FormData();
    for (const [key, value] of Object.entries(payload)) form.append(key, String(value));
    if (kind !== 'sticker' && caption) form.append('caption', String(caption).slice(0, 900));
    const filename = String(mediaResult.filename || `${kind}.${kind === 'photo' ? 'jpg' : kind === 'voice' ? 'ogg' : kind === 'video' ? 'mp4' : 'bin'}`).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
    form.append(field, new Blob([bytes], { type: String(mediaResult.contentType || 'application/octet-stream').slice(0,100) }), filename);
    init = { method: 'POST', body: form, signal: AbortSignal.timeout(15000) };
  } else {
    let url;
    try { url = assertPublicUrl(mediaResult.url); } catch { return { delivered: false, error: 'invalid_media_url' }; }
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'api.telegram.org' || host.endsWith('.telegram.org') || host === 't.me' || host.endsWith('.t.me') || host === 'telegram.me' || host.endsWith('.telegram.me')) return { delivered: false, error: 'invalid_media_url' };
    let current = url;
    let mediaBytes = null;
    let fallbackToValidatedUrl = false;
    try {
      for (let hop = 0; hop <= 3; hop += 1) {
        current = assertPublicUrl(current);
        const mediaResponse = await fetch(current, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8000) });
        if ([301, 302, 303, 307, 308].includes(mediaResponse.status)) {
          const location = mediaResponse.headers.get('location');
          if (!location || hop === 3) return { delivered: false, error: 'invalid_media_url' };
          current = assertPublicUrl(new URL(location, current).toString());
          continue;
        }
        if (!mediaResponse.ok) return { delivered: false, error: 'media_fetch_failed' };
        const declared = Number(mediaResponse.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > 20 * 1024 * 1024) return { delivered: false, error: 'media_too_large' };
        const reader = mediaResponse.body?.getReader?.();
        if (!reader) {
          mediaBytes = new Uint8Array(await mediaResponse.arrayBuffer());
          if (mediaBytes.byteLength > 20 * 1024 * 1024) return { delivered: false, error: 'media_too_large' };
        } else {
          const chunks = [];
          let size = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > 20 * 1024 * 1024) {
                await reader.cancel('media_too_large').catch(() => {});
                return { delivered: false, error: 'media_too_large' };
              }
              chunks.push(value);
            }
          } finally { reader.releaseLock?.(); }
          mediaBytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { mediaBytes.set(chunk, offset); offset += chunk.byteLength; }
        }
        const responseType = mediaResponse.headers.get('content-type') || 'application/octet-stream';
        return sendTelegramMedia(env, chatId, { ...mediaResult, url: undefined, bytes: mediaBytes, contentType: responseType }, threadId, replyToMessageId, caption);
      }
    } catch (error) {
      if (/SSRF_BLOCKED|invalid URL/i.test(String(error?.message || error)) || current !== url || !/^https:\/\//i.test(current)) return { delivered: false, error: 'invalid_media_url' };
      fallbackToValidatedUrl = true;
    }
    if (fallbackToValidatedUrl) {
      payload[field] = current;
      if (kind !== 'sticker' && caption) payload.caption = String(caption).slice(0, 900);
      init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) };
    } else {
      return { delivered: false, error: 'invalid_media_url' };
    }
  }
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${methods[kind]}`, init);
    const result = await response.json().catch(() => ({}));
    if (response.ok && result.ok === true) return { delivered: true };
    if (replyToMessageId != null) {
      return sendTelegramMedia(env, chatId, mediaResult, threadId, null, caption);
    }
    return { delivered: false, error: result?.description || 'delivery_failed' };
  } catch { return { delivered: false, error: 'delivery_failed' }; }
}

export function splitTelegramReply(text, maxChars = 3500, maxChunks = 6) {
  let remaining = String(text ?? '').replace(/\r\n?/g, '\n');
  if (remaining.length <= maxChars) return [remaining];

  const chunks = [];
  while (remaining.length > maxChars && chunks.length < maxChunks - 1) {
    const newline = remaining.lastIndexOf('\n', maxChars - 1);
    const space = remaining.lastIndexOf(' ', maxChars - 1);
    const boundary = newline > 0 ? newline + 1 : (space > 0 ? space + 1 : maxChars);
    chunks.push(remaining.slice(0, boundary));
    remaining = remaining.slice(boundary);
  }
  if (remaining.length > maxChars) {
    const limit = Math.max(1, maxChars - 1);
    const newline = remaining.lastIndexOf('\n', limit - 1);
    const space = remaining.lastIndexOf(' ', limit - 1);
    const boundary = newline > 0 ? newline + 1 : (space > 0 ? space + 1 : limit);
    chunks.push(`${remaining.slice(0, boundary).trimEnd()}…`);
  } else if (remaining) chunks.push(remaining);
  return chunks;
}

export function completionReplySummary(body, replyTarget, secrets, jobStatus = null) {
  const retrying = jobStatus === 'retry_wait';
  const isTelegram = /^telegram:/i.test(replyTarget ?? '');
  const answer = redactSensitiveText(String(retrying
    ? `This attempt failed and the job will be retried. ${body.error ?? ''}`
    : body.ok ? (body.output ?? '') : (body.error ?? '')), secrets, isTelegram ? 16000 : 500);
  // Preserve the answer's formatting for Telegram and do not include its echoed prompt header.
  const cleanAnswer = isTelegram ? answer.replace(/^\s*\[Cloud fallback:[^\]]*\]\s*/gim, '').trim() : answer;
  return isTelegram ? cleanAnswer : cleanAnswer.replace(/[\r\n]+/g, ' ').slice(0, 240);
}

export async function recordTelegramReplyDelivery(doState, jobKey, replyTarget, replyStatus, provider) {
  if (!replyTarget || !/^telegram:/i.test(replyTarget)) return;
  await doState.recordHopTelemetry?.(jobKey, 'telegram_reply_delivery', {
    agent: 'telegram',
    status: replyStatus?.delivered === true ? 'delivered' : 'failed',
    source: 'telegram',
    extra: { provider: provider ?? null },
  });
}

export function workerVersionMetadata(env = {}) {
  const value = env.CF_VERSION_METADATA;
  if (!value || typeof value !== 'object') return null;
  const metadata = {};
  for (const key of ['id', 'tag', 'timestamp']) {
    if (typeof value[key] === 'string' && value[key].length <= 160) metadata[key] = value[key];
  }
  return Object.keys(metadata).length ? metadata : null;
}

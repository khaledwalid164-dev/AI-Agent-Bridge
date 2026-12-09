const encoder = new TextEncoder();
const maxBytes = 32768;
const replayWindowSeconds = 300;

export async function verifySlackEvent({ raw, timestamp, signature }, settings, now = Date.now()) {
  const allowedChannels = (Array.isArray(settings.channelId) ? settings.channelId : String(settings.channelId || '').split(','))
    .map(channel => channel.trim())
    .filter(Boolean);
  if (!settings.signingSecret || !settings.teamId || allowedChannels.length === 0 || !settings.appId) {
    throw new Error('Slack ingress is disabled until its identity is configured');
  }

  if (typeof raw !== 'string' || encoder.encode(raw).byteLength > maxBytes ||
      typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Math.floor(now / 1000) - Number(timestamp)) > replayWindowSeconds ||
      typeof signature !== 'string' || !/^v0=[0-9a-f]{64}$/.test(signature)) {
    throw new Error('Invalid Slack request authentication');
  }

  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(settings.signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  );
  const digest = Uint8Array.from(signature.slice(3).match(/../g), hex => Number.parseInt(hex, 16));
  if (!await crypto.subtle.verify('HMAC', key, digest, encoder.encode(`v0:${timestamp}:${raw}`))) {
    throw new Error('Invalid Slack request authentication');
  }

  let payload;
  try { payload = JSON.parse(raw); } catch { throw new Error('Invalid Slack request authentication'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid Slack request authentication');
  }
  if (payload?.type === 'url_verification' && typeof payload.challenge === 'string') {
    return { kind: 'challenge', challenge: payload.challenge };
  }
  if (payload?.type !== 'event_callback' || payload.team_id !== settings.teamId ||
      payload.api_app_id !== settings.appId || !allowedChannels.includes(payload.event?.channel) ||
      typeof payload.event_id !== 'string' || !payload.event_id.trim() || payload.event_id.length > 256) {
    throw new Error('Slack event is outside the configured scope');
  }
  const event = payload.event;
  if (event.bot_id || event.subtype === 'bot_message' || event.app_id || (settings.botUserId && event.user === settings.botUserId)) {
    return { kind: 'ignored', eventId: payload.event_id };
  }
  if ((event.type !== 'message' && event.type !== 'app_mention') || event.subtype ||
      typeof event.user !== 'string' || typeof event.text !== 'string' ||
      typeof event.ts !== 'string' || !/^\d{1,16}\.\d{1,9}$/.test(event.ts) ||
      (event.thread_ts !== undefined && (typeof event.thread_ts !== 'string' || !/^\d{1,16}\.\d{1,9}$/.test(event.thread_ts)))) {
    return { kind: 'ignored', eventId: payload.event_id };
  }
  return {
    kind: 'message',
    eventType: event.type,
    isMention: event.type === 'app_mention',
    channelId: event.channel,
    eventId: payload.event_id,
    slackUserId: event.user,
    messageTimestamp: event.ts,
    threadTimestamp: event.thread_ts ?? event.ts,
    text: event.text,
  };
}

const enc = new TextEncoder();

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = enc.encode(a);
  const right = enc.encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

export async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function isTimestampFresh(timestamp, maxSkewSeconds = 300, nowSeconds = Math.floor(Date.now() / 1000)) {
  const value = Number(timestamp);
  return Number.isFinite(value) && Math.abs(nowSeconds - value) <= maxSkewSeconds;
}

export async function verifyBridgeHmac({ rawBody, timestamp, signature, secret, nowSeconds }) {
  if (!secret || !timestamp || !signature || !isTimestampFresh(timestamp, 300, nowSeconds)) return false;
  const expected = `sha256=${await hmacSha256Hex(secret, `${timestamp}.${rawBody}`)}`;
  return timingSafeEqual(expected, signature);
}

export async function verifyNotionSignature({ rawBody, signature, secret }) {
  if (!secret || !signature) return false;
  return timingSafeEqual(`sha256=${await hmacSha256Hex(secret, rawBody)}`, signature);
}

function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d+$/.test(part))) return null;
  const values = parts.map(Number);
  return values.every(value => value >= 0 && value <= 255) ? values : null;
}

function isBlockedIpv4([a, b]) {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export function assertPublicUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('SSRF_BLOCKED: invalid URL'); }
  if (url.protocol !== 'https:') throw new Error('SSRF_BLOCKED: https required');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`SSRF_BLOCKED: private hostname ${host}`);
  }
  const ipv4 = parseIpv4(host);
  if (ipv4 && isBlockedIpv4(ipv4)) throw new Error(`SSRF_BLOCKED: private IPv4 ${host}`);
  if (host.includes(':')) {
    if (host === '::1' || host === '::' || /^(fc|fd|fe[89ab])/.test(host) || host.startsWith('64:ff9b:') || host.startsWith('2002:')) {
      throw new Error(`SSRF_BLOCKED: private IPv6 ${host}`);
    }
    const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16);
      const low = Number.parseInt(mapped[2], 16);
      const octets = [high >> 8, high & 255, low >> 8, low & 255];
      if (isBlockedIpv4(octets)) throw new Error(`SSRF_BLOCKED: mapped IPv4 ${host}`);
    }
  }
  return url.toString();
}

export async function safeFetch(url, init = {}) {
  return fetch(assertPublicUrl(url), { ...init, redirect: 'manual' });
}

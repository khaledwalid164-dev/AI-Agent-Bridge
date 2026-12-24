/**
 * AI-Agent-Bridge — Instinct 1-Minute Gmail Poller (Google Apps Script)
 *
 * Polls unread Gmail messages matching `[AI-BRIDGE]` from allowlisted senders every 1 minute,
 * signs each normalized JSON payload with HMAC-SHA256 (`X-Bridge-Timestamp` + `X-Bridge-Signature`),
 * forwards it to the Cloudflare Worker `/inbox` endpoint (`sender: "instinct"` so `/code` and
 * privileged modes are automatically downgraded by Worker defense-in-depth), and labels processed
 * threads with `AI-BRIDGE-PROCESSED` so duplicates are prevented.
 *
 * Script Properties required (Project Settings -> Script properties):
 *   - BRIDGE_URL:            https://<your-worker>.workers.dev/inbox
 *   - CF_HMAC_SECRET:        independent webhook signing key from the DPAPI vault (never the daemon bearer)
 *   - ALLOWED_SENDERS:       Required comma-separated allowlisted email addresses (fails closed if empty)
 */

var INSTINCT_QUERY = 'is:unread "[AI-BRIDGE]" -label:AI-BRIDGE-PROCESSED -from:me';
var PROCESSED_LABEL = 'AI-BRIDGE-PROCESSED';
var MAX_BODY_CHARS = 12000;
var MAX_PAYLOAD_BYTES = 26000;

function utf8ByteLength(text) {
  var str = String(text || '');
  if (typeof Utilities !== 'undefined' && typeof Utilities.newBlob === 'function') {
    return Utilities.newBlob(str).getBytes().length;
  }
  var bytes = 0;
  for (var i = 0; i < str.length; i += 1) {
    var code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i += 1; }
    else bytes += 3;
  }
  return bytes;
}

function truncateToUtf8Bytes(text, maxBytes) {
  var str = String(text || '');
  if (utf8ByteLength(str) <= maxBytes) return str;
  var low = 0;
  var high = str.length;
  while (low < high) {
    var mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(str.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return str.slice(0, low);
}

function computeBridgeSignatureHex(secret, timestamp, rawBody) {
  var signingInput = String(timestamp) + '.' + String(rawBody);
  var rawBytes = Utilities.computeHmacSha256Signature(signingInput, String(secret), Utilities.Charset.UTF_8);
  var hex = [];
  for (var i = 0; i < rawBytes.length; i += 1) {
    var b = rawBytes[i] < 0 ? rawBytes[i] + 256 : rawBytes[i];
    hex.push((b < 16 ? '0' : '') + b.toString(16));
  }
  return 'sha256=' + hex.join('');
}

function extractPlainEmailAddress(fromHeader) {
  var raw = String(fromHeader || '').trim();
  var angleMatch = raw.match(/<([^>\s]+@[^>\s]+)>/);
  if (angleMatch) return angleMatch[1].toLowerCase();
  var directMatch = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return directMatch ? directMatch[0].toLowerCase() : '';
}

function isAllowedEmailSender(senderEmail, allowedSendersCsv) {
  if (!senderEmail) return false;
  var entries = String(allowedSendersCsv || '')
    .split(',')
    .map(function (s) { return s.trim().toLowerCase(); })
    .filter(Boolean);
  if (entries.length === 0) return false;
  return entries.indexOf(senderEmail) !== -1;
}

function hasPassingAuthResults(message) {
  // N145: From header alone is spoofable; require SPF or DKIM pass in
  // Authentication-Results from the raw headers.
  try {
    var raw = String(message.getRawContent() || '');
    var head = raw.split(/\r?\n\r?\n/)[0] || '';
    var unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
    var m = unfolded.match(/^Authentication-Results:[^\r\n]*/gim) || [];
    if (m.length === 0) return false;
    // Only the topmost header, only if issued by mx.google.com: forged
    // lower Authentication-Results headers must never be trusted.
    var topmost = String(m[0] || '').toLowerCase();
    if (!/^authentication-results:\s*mx\.google\.com\b/.test(topmost)) return false;
    return /\bspf=pass\b/.test(topmost) || /\bdkim=pass\b/.test(topmost);
  } catch (e) { return false; }
}

function buildInstinctEmailPayload(message) {
  var fromHeader = message.getFrom();
  var originalSender = extractPlainEmailAddress(fromHeader);
  var subject = String(message.getSubject() || '').trim().slice(0, 500);
  var body = truncateToUtf8Bytes(String(message.getPlainBody() || '').trim().slice(0, MAX_BODY_CHARS), MAX_PAYLOAD_BYTES);
  var cleanedSubject = subject.replace(/\[AI-BRIDGE\]/ig, '').trim();
  var task = truncateToUtf8Bytes(cleanedSubject ? (cleanedSubject + '\n\n' + body).trim() : body, MAX_PAYLOAD_BYTES);
  return {
    idempotency_key: 'gmail-' + String(message.getId()),
    sender: 'instinct',
    original_sender: originalSender,
    source_authorization: 'apps-script-hmac',
    subject: subject,
    task: task,
  };
}

function getOrCreateProcessedLabel() {
  var existing = GmailApp.getUserLabelByName(PROCESSED_LABEL);
  return existing || GmailApp.createLabel(PROCESSED_LABEL);
}

function pollInstinctBridge() {
  var props = PropertiesService.getScriptProperties();
  var bridgeUrl = props.getProperty('BRIDGE_URL') || '';
  if (!bridgeUrl) {
    throw new Error('Missing Script Property: BRIDGE_URL');
  }
  var webhookSecret = props.getProperty('CF_HMAC_SECRET') || '';
  var allowedSenders = props.getProperty('ALLOWED_SENDERS') || '';

  if (!webhookSecret) {
    throw new Error('Missing Script Property: CF_HMAC_SECRET');
  }
  var normalizedBridgeUrl = String(bridgeUrl || '').trim();
  if (!/^https:\/\/(?:[a-z0-9-]+\.)*workers\.dev(?::443)?\/inbox$/i.test(normalizedBridgeUrl)) {
    throw new Error('BRIDGE_URL must be an HTTPS Cloudflare Workers /inbox endpoint');
  }

  var label = getOrCreateProcessedLabel();
  var threads = GmailApp.search(INSTINCT_QUERY, 0, 20);
  var forwarded = 0;

  for (var t = 0; t < threads.length; t += 1) {
    var thread = threads[t];
    var messages = thread.getMessages();
    var allHandled = true;

    for (var m = 0; m < messages.length; m += 1) {
      var msg = messages[m];
      if (!msg.isUnread()) continue;
      var payload = buildInstinctEmailPayload(msg);
      if (!isAllowedEmailSender(payload.original_sender, allowedSenders) || !hasPassingAuthResults(msg)) {
        msg.markRead();
        continue;
      }
      if (!payload.task) {
        msg.markRead();
        continue;
      }

      var rawBody = JSON.stringify(payload);
      var ts = String(Math.floor(Date.now() / 1000));
      var sig = computeBridgeSignatureHex(webhookSecret, ts, rawBody);

      var response = UrlFetchApp.fetch(bridgeUrl, {
        method: 'post',
        followRedirects: false,
        contentType: 'application/json',
        headers: {
          'X-Bridge-Timestamp': ts,
          'X-Bridge-Signature': sig,
        },
        payload: rawBody,
        muteHttpExceptions: true,
      });

      var code = response.getResponseCode();
      if (code === 200 || code === 202 || code === 409) {
        msg.markRead();
        forwarded += 1;
      } else if (code === 400 || code === 403 || code === 413) {
        msg.markRead();
        Logger.log('Bridge permanently rejected message ' + msg.getId() + ': HTTP ' + code);
      } else {
        allHandled = false;
        Logger.log('Bridge delivery failed for message ' + msg.getId() + ': HTTP ' + code);
      }
    }

    if (allHandled) {
      thread.addLabel(label);
    }
  }

  return { threads: threads.length, forwarded: forwarded };
}

function setupOneMinuteTrigger() {
  var existing = ScriptApp.getProjectTriggers();
  for (var i = 0; i < existing.length; i += 1) {
    if (existing[i].getHandlerFunction() === 'pollInstinctBridge') {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger('pollInstinctBridge')
    .timeBased()
    .everyMinutes(1)
    .create();
}

function constantTimeEqual(a, b) {
  var left = String(a || '');
  var right = String(b || '');
  var len = Math.max(left.length, right.length);
  var diff = left.length ^ right.length;
  for (var i = 0; i < len; i += 1) {
    var ca = i < left.length ? left.charCodeAt(i) : 0;
    var cb = i < right.length ? right.charCodeAt(i) : 0;
    diff = diff | (ca ^ cb);
  }
  return diff === 0;
}

function verifyInboundBridgeHmac(secret, timestamp, rawBody, signatureHeader, maxSkewSeconds, nowSeconds) {
  if (!secret || !timestamp || !signatureHeader || typeof rawBody !== 'string') return false;
  var tsNum = Number(String(timestamp).trim());
  if (!isFinite(tsNum)) return false;
  var skew = typeof maxSkewSeconds === 'number' ? maxSkewSeconds : 300;
  var nowSec = typeof nowSeconds === 'number' ? nowSeconds : Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > skew) return false;
  var sig = String(signatureHeader).trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(sig)) {
    sig = 'sha256=' + sig;
  }
  if (!/^sha256=[0-9a-f]{64}$/.test(sig)) return false;
  var expected = computeBridgeSignatureHex(secret, String(timestamp).trim(), rawBody);
  return constantTimeEqual(expected, sig);
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  var wanted = String(targetName || '').toLowerCase();
  for (var key in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, key) && String(key).toLowerCase() === wanted) {
      return String(headers[key] || '');
    }
  }
  return '';
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var props = PropertiesService.getScriptProperties();
  var webhookSecret = props.getProperty('CF_HMAC_SECRET') || props.getProperty('EMAIL_WEBHOOK_SECRET') || '';
  var allowedSenders = props.getProperty('ALLOWED_SENDERS') || '';
  if (!webhookSecret) {
    return jsonResponse({ ok: false, error: 'missing_hmac_secret' });
  }

  var rawBody = e && e.postData && typeof e.postData.contents === 'string' ? e.postData.contents : '';
  if (!rawBody) {
    return jsonResponse({ ok: false, error: 'missing_body' });
  }

  // Apps Script doPost does not expose arbitrary HTTP headers, so the
  // signed JSON envelope {timestamp, signature, payload} is the durable
  // form; header form is kept for the current Worker sender during
  // migration. Query-param signatures are never accepted (log leakage).
  var envelope = null;
  try { envelope = JSON.parse(rawBody); } catch (err) { envelope = null; }
  var signedBody = rawBody;
  var ts = '';
  var sig = '';
  if (envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      && typeof envelope.payload === 'string' && envelope.payload
      && (envelope.signature || envelope.sig)) {
    signedBody = envelope.payload;
    ts = String(envelope.timestamp || envelope.ts || '').trim();
    sig = String(envelope.signature || envelope.sig || '').trim();
  } else {
    var headers = (e && e.headers) ? e.headers : {};
    ts = getHeaderCaseInsensitive(headers, 'x-bridge-timestamp');
    sig = getHeaderCaseInsensitive(headers, 'x-bridge-signature');
  }
  if (!ts || !sig || !verifyInboundBridgeHmac(webhookSecret, ts, signedBody, sig, 300)) {
    return jsonResponse({ ok: false, error: 'unauthorized' });
  }

  var payload;
  try {
    payload = JSON.parse(signedBody);
  } catch (err) {
    return jsonResponse({ ok: false, error: 'invalid_json' });
  }

  var rawTarget = String((payload && (payload.reply_target || payload.to)) || '').replace(/^(?:email|outlook|gmail):/i, '');
  var recipient = extractPlainEmailAddress(rawTarget);
  if (!isAllowedEmailSender(recipient, allowedSenders)) {
    return jsonResponse({ ok: false, error: 'recipient_not_allowlisted' });
  }

  var statusTag = String((payload && payload.status) || 'update').replace(/[\r\n]+/g, ' ').trim().slice(0, 40) || 'update';
  var taskHint = String((payload && (payload.task || payload.idempotency_key)) || 'Bridge Reply').replace(/[\r\n]+/g, ' ').slice(0, 120);
  var subject = '[AI-BRIDGE-REPLY] ' + statusTag + ' - ' + taskHint;
  var summaryText = String((payload && (payload.summary || payload.body || payload.message)) || '').slice(0, 12000);
  var metaFooter = '\n\n---\nProvider: ' + String((payload && payload.provider) || 'bridge') +
    '\nIdempotency Key: ' + String((payload && payload.idempotency_key) || 'none');

  GmailApp.sendEmail(recipient, subject, summaryText + metaFooter);
  try {
    if (typeof GmailApp !== 'undefined' && typeof GmailApp.search === 'function' && typeof GmailApp.getUserLabelByName === 'function') {
      var sentLabel = getOrCreateProcessedLabel();
      var sentThreads = GmailApp.search('in:sent subject:"' + subject.replace(/"/g, '') + '" -label:' + PROCESSED_LABEL, 0, 5);
      for (var st = 0; st < sentThreads.length; st += 1) {
        sentThreads[st].addLabel(sentLabel);
      }
    }
  } catch (labelErr) {}
  return jsonResponse({
    ok: true,
    delivered: true,
    recipient: recipient,
    idempotency_key: String((payload && payload.idempotency_key) || ''),
  });
}

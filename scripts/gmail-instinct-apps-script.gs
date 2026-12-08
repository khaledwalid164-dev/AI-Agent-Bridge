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
 *   - BRIDGE_URL:            https://ai-agent-bridge.khaledwalid164.workers.dev/inbox
 *   - CF_HMAC_SECRET:        independent webhook signing key from the DPAPI vault (never the daemon bearer)
 *   - ALLOWED_SENDERS:       Required comma-separated allowlisted email addresses (fails closed if empty)
 */

var INSTINCT_QUERY = 'is:unread "[AI-BRIDGE]" -label:AI-BRIDGE-PROCESSED';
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
  var bridgeUrl = props.getProperty('BRIDGE_URL') || 'https://ai-agent-bridge.khaledwalid164.workers.dev/inbox';
  var webhookSecret = props.getProperty('CF_HMAC_SECRET') || '';
  var allowedSenders = props.getProperty('ALLOWED_SENDERS') || '';

  if (!webhookSecret) {
    throw new Error('Missing Script Property: CF_HMAC_SECRET');
  }
  var parsedBridgeUrl;
  try { parsedBridgeUrl = new URL(bridgeUrl); } catch (e) { throw new Error('Invalid BRIDGE_URL'); }
  if (parsedBridgeUrl.protocol !== 'https:' || !/^(?:[a-z0-9-]+\.)*workers\.dev$/i.test(parsedBridgeUrl.hostname) || parsedBridgeUrl.username || parsedBridgeUrl.password || parsedBridgeUrl.pathname !== '/inbox' || parsedBridgeUrl.search || parsedBridgeUrl.hash) {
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
      if (!isAllowedEmailSender(payload.original_sender, allowedSenders)) {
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

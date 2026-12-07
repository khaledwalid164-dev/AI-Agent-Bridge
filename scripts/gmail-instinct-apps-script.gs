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
 *   - ALLOWED_SENDERS:       Comma-separated allowlisted email addresses (optional if Worker enforces ALLOWED_EMAIL_SENDERS)
 */

var INSTINCT_QUERY = 'is:unread "[AI-BRIDGE]" -label:AI-BRIDGE-PROCESSED';
var PROCESSED_LABEL = 'AI-BRIDGE-PROCESSED';
var MAX_BODY_CHARS = 12000;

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
  var subject = String(message.getSubject() || '').trim();
  var body = String(message.getPlainBody() || '').trim().slice(0, MAX_BODY_CHARS);
  var cleanedSubject = subject.replace(/\[AI-BRIDGE\]/ig, '').trim();
  var task = cleanedSubject ? (cleanedSubject + '\n\n' + body).trim() : body;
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
      } else if (code === 400 || code === 401 || code === 403) {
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

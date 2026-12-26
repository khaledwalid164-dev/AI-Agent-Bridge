// 24/7 Cloud SQLite Database Commands (/profile & /remember) for Telegram.
// Pure Web/JS module (zero Node-only APIs) so Cloudflare Workers and tests share one path.

import { commandSuffixAllowed } from './telegram-agents.mjs';
import { sanitizeExtractedMemory, scrubSensitiveUserContext } from './client-intelligence.mjs';
import { redactSensitiveText } from './security.mjs';
import {
  containsSensitiveSecret,
  isExplicitMemoryOptOut,
  resolveProfileTimezone,
} from './telegram-companion-planner.mjs';

const BIDI_ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const UNTRUSTED_CONTEXT_TAG_RE = /<\/?\s*untrusted_user_context\b[^>]*>/gi;

const MAX_MERGED_NOTES_CHARS = 2400;
const MAX_PROFILE_INTERESTS = 6;
const MAX_PROFILE_NOTES_PREVIEW = 5;
const DEFAULT_RETENTION_DAYS = 30;

function normalizeDbCommandText(text) {
  return String(text ?? '')
    .replace(BIDI_ZERO_WIDTH_RE, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
}

/**
 * Parse `/profile` or `/remember <fact>` (with optional `@BotName` suffix).
 * Returns `{ command: 'profile' | 'remember', arg }` or `null`.
 */
export function parseTelegramDbCommand(text, expectedBotUsername) {
  const normalized = normalizeDbCommandText(text);
  const match = normalized.match(/^\/(profile|remember)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!match || !commandSuffixAllowed(match[2], expectedBotUsername)) return null;
  return {
    command: match[1].toLowerCase(),
    arg: String(match[3] ?? '').trim(),
  };
}

function stripUnsafeMarkupAndControls(value) {
  return String(value ?? '')
    .replace(BIDI_ZERO_WIDTH_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(UNTRUSTED_CONTEXT_TAG_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function redactAnyResidualSecret(text) {
  const preRedacted = redactSensitiveText(String(text ?? ''), [], Infinity);
  return preRedacted
    .replace(/(?:AIza|ghp_|github_pat_|xox[baprs]-|sk-|gsk_|hf_)\S*/gi, '[REDACTED]')
    .replace(/\b(?:bearer)\s+\S{12,}/gi, '[REDACTED]')
    .replace(/\b(?:password|api[_-]?key)\s*[:=]\s*\S*/gi, '[REDACTED]');
}

function sanitizeDisplaySnippet(value, maxLength = 120) {
  const stripped = stripUnsafeMarkupAndControls(value);
  if (!stripped) return '';
  const memCleaned = sanitizeExtractedMemory(stripped, maxLength);
  const scrubbed = scrubSensitiveUserContext(memCleaned || stripped);
  const finalSafe = redactAnyResidualSecret(scrubbed)
    .replace(BIDI_ZERO_WIDTH_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(UNTRUSTED_CONTEXT_TAG_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!finalSafe) return '';
  return finalSafe.length > maxLength ? finalSafe.slice(0, maxLength).trim() : finalSafe;
}

function sanitizeFactForStorage(rawFact) {
  const preCleaned = stripUnsafeMarkupAndControls(rawFact);
  if (!preCleaned) return '';
  const memSafe = sanitizeExtractedMemory(preCleaned, 1000);
  return stripUnsafeMarkupAndControls(memSafe);
}

function extractMemoryNoteLines(rawNotes) {
  const candidates = [];
  if (typeof rawNotes === 'string') {
    candidates.push(...rawNotes.split(/\r?\n/));
  } else if (Array.isArray(rawNotes)) {
    for (const item of rawNotes) {
      if (typeof item === 'string') candidates.push(...item.split(/\r?\n/));
      else if (item && typeof item === 'object' && typeof item.content === 'string') {
        candidates.push(...item.content.split(/\r?\n/));
      }
    }
  }
  const seen = new Set();
  const lines = [];
  for (const candidate of candidates) {
    const clean = sanitizeDisplaySnippet(candidate, 1000);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(clean);
  }
  return lines;
}

function mergeMemoryNotes(existingRaw, newFact, maxChars = MAX_MERGED_NOTES_CHARS) {
  const existingLines = extractMemoryNoteLines(existingRaw);
  const newKey = newFact.toLowerCase();
  const deduped = existingLines.filter(line => line.toLowerCase() !== newKey);
  deduped.push(newFact);

  while (deduped.length > 1 && deduped.join('\n').length > maxChars) {
    deduped.shift();
  }
  let joined = deduped.join('\n');
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars).trim();
  }
  return joined;
}

async function safeDoCall(fn) {
  if (typeof fn !== 'function') return null;
  try {
    return await Promise.resolve().then(() => fn());
  } catch {
    return null;
  }
}

async function deliverReply(sendReply, env, chatId, text, threadId) {
  if (typeof sendReply !== 'function') return false;
  try {
    const res = await Promise.resolve(sendReply(env, chatId, text, threadId));
    if (res === true) return true;
    if (res && typeof res === 'object') return Boolean(res.ok === true || res.delivered === true);
    return Boolean(res);
  } catch {
    return false;
  }
}

function hasExplicitMemoryOptOut(profile, optInRes = null) {
  if (isExplicitMemoryOptOut(profile, optInRes)) return true;
  if (optInRes === false || optInRes === 0) return true;
  if (optInRes && typeof optInRes === 'object' && optInRes.exists !== false) {
    if (optInRes.memory_opt_in === false || optInRes.memory_opt_in === 0) return true;
    if (optInRes.opted_in === false && optInRes.exists === true) return true;
  }
  return false;
}

function resolveMemoryState(optInRes, clientProfile) {
  if (hasExplicitMemoryOptOut(clientProfile, optInRes)) {
    const profDays = Number(optInRes?.retention_days ?? clientProfile?.retention_days);
    return {
      memoryOn: false,
      retentionDays: Number.isFinite(profDays) && profDays > 0 ? Math.trunc(profDays) : DEFAULT_RETENTION_DAYS,
    };
  }
  let memoryOn = null;
  let retentionDays = null;

  if (optInRes !== null && optInRes !== undefined) {
    if (typeof optInRes === 'boolean' || typeof optInRes === 'number') {
      memoryOn = Boolean(optInRes);
    } else if (typeof optInRes === 'object') {
      const explicitMissing = optInRes.exists === false;
      if (!explicitMissing || clientProfile?.memory_opt_in === undefined) {
        if (optInRes.opted_in !== undefined) memoryOn = Boolean(optInRes.opted_in);
        else if (optInRes.memory_opt_in !== undefined) {
          memoryOn = Boolean(Number(optInRes.memory_opt_in) === 1 || optInRes.memory_opt_in === true);
        } else if (optInRes.memory_enabled !== undefined) {
          memoryOn = Boolean(Number(optInRes.memory_enabled) === 1 || optInRes.memory_enabled === true);
        }
      }
      const optDays = Number(optInRes.retention_days);
      if (Number.isFinite(optDays) && optDays > 0) retentionDays = Math.trunc(optDays);
    }
  }

  if (memoryOn === null) {
    memoryOn = Boolean(
      clientProfile?.memory_opt_in === true
      || Number(clientProfile?.memory_opt_in) === 1
      || clientProfile?.memory_enabled === true
      || Number(clientProfile?.memory_enabled) === 1,
    );
  }
  if (retentionDays === null) {
    const profDays = Number(clientProfile?.retention_days);
    retentionDays = Number.isFinite(profDays) && profDays > 0
      ? Math.trunc(profDays)
      : DEFAULT_RETENTION_DAYS;
  }

  return { memoryOn, retentionDays };
}

function extractInterests(clientProfile, tgProfile) {
  const raw = [
    ...(Array.isArray(tgProfile?.interests) ? tgProfile.interests : []),
    ...(Array.isArray(clientProfile?.interests) ? clientProfile.interests : []),
  ];
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    const topic = typeof item === 'string' ? item : item?.topic ?? item?.name ?? '';
    const clean = sanitizeDisplaySnippet(topic, 60);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
    if (list.length >= MAX_PROFILE_INTERESTS) break;
  }
  return list;
}

function countActivePlans(plansRes) {
  const items = Array.isArray(plansRes)
    ? plansRes
    : (Array.isArray(plansRes?.plans) ? plansRes.plans : []);
  return items.filter(item => !item?.status || String(item.status).toLowerCase() === 'active').length;
}

function countActiveReminders(remindersRes) {
  const items = Array.isArray(remindersRes)
    ? remindersRes
    : (Array.isArray(remindersRes?.reminders) ? remindersRes.reminders : []);
  return items.slice(0, 50).filter(item => {
    if (!item?.status) return true;
    const status = String(item.status).toLowerCase();
    return status === 'pending' || status === 'sending' || status === 'active' || status === 'scheduled';
  }).length;
}

function extractStudyGoals(clientProfile, cloudCtx, memoryNotes) {
  const candidates = [
    ...(Array.isArray(clientProfile?.study_goals) ? clientProfile.study_goals : []),
    ...(Array.isArray(cloudCtx?.memory_notes) ? cloudCtx.memory_notes : []),
    ...(Array.isArray(memoryNotes) ? memoryNotes : []),
  ];
  const seen = new Set();
  const goals = [];
  for (const item of candidates) {
    const raw = typeof item === 'string' ? item : item?.content ?? '';
    const m = String(raw).match(/^\s*study_goal\s*:\s*(.+)$/i);
    const body = m ? m[1] : (Array.isArray(clientProfile?.study_goals) && clientProfile.study_goals.includes(item) ? String(raw) : '');
    const clean = sanitizeDisplaySnippet(body, 80);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    goals.push(clean);
    if (goals.length >= 3) break;
  }
  return goals;
}

function formatProfileCard({
  preferredName,
  preferredModel,
  language,
  preferredFormat,
  timezone,
  memoryOn,
  retentionDays,
  interests,
  studyGoals,
  memoryNotes,
  activePlansCount,
  activeRemindersCount,
}, { arabic = false } = {}) {
  const notesPreview = memoryNotes.slice(-MAX_PROFILE_NOTES_PREVIEW);
  const interestsText = interests.length ? interests.join('، ') : '—';
  const interestsTextEn = interests.length ? interests.join(', ') : '—';
  const goalsTextAr = studyGoals.length ? studyGoals.join('، ') : '—';
  const goalsTextEn = studyGoals.length ? studyGoals.join(', ') : '—';

  if (arabic) {
    const notesBlock = notesPreview.length
      ? notesPreview.map(note => `• ${note}`).join('\n')
      : '• لا توجد ملاحظات محفوظة بعد';
    return [
      '🗂️ ملفك السحابي (Cloud SQLite 24/7)',
      `• الاسم المفضل: ${preferredName || '—'}`,
      `• النموذج المفضل: ${preferredModel || '—'} · اللغة: ${language || '—'}`,
      `• الأسلوب المفضل: ${preferredFormat || '—'} · المنطقة الزمنية: ${timezone || 'UTC'}`,
      `• الذاكرة السحابية: ${memoryOn ? 'ON (مفعّلة)' : 'OFF (متوقفة)'} · الاحتفاظ: ${retentionDays} يوماً`,
      `• الاهتمامات: ${interestsText}`,
      `• أهداف الدراسة: ${goalsTextAr}`,
      `• ملاحظات الذاكرة (${notesPreview.length}):\n${notesBlock}`,
      `• الخطط النشطة: ${activePlansCount} · التذكيرات النشطة: ${activeRemindersCount}`,
      '• الاستمرارية: تعمل حتى لو اللابتوب مغلق (حفظ 24/7 في Cloud SQLite).',
      'الأوامر: /remember <fact> · /mydata export · /mydata delete',
    ].join('\n');
  }

  const notesBlock = notesPreview.length
    ? notesPreview.map(note => `- ${note}`).join('\n')
    : '- No saved memory notes yet';
  return [
    '🗂️ Cloud Profile (24/7 Cloud SQLite)',
    `• Preferred name: ${preferredName || '—'}`,
    `• Preferred model: ${preferredModel || '—'} · Language: ${language || '—'}`,
    `• Preferred format: ${preferredFormat || '—'} · Timezone: ${timezone || 'UTC'}`,
    `• Cloud DB memory: ${memoryOn ? 'ON' : 'OFF'} · Retention: ${retentionDays} days`,
    `• Interests: ${interestsTextEn}`,
    `• Study goals: ${goalsTextEn}`,
    `• Saved memory notes (${notesPreview.length}):\n${notesBlock}`,
    `• Active plans: ${activePlansCount} · Active reminders: ${activeRemindersCount}`,
    '• Persistence: 24/7 Cloud SQLite — works even when laptop is closed.',
    'Commands: /remember <fact> · /mydata export · /mydata delete',
  ].join('\n');
}

async function handleProfileCommand({ env, doState, userId, chatId, threadId, arabic, sendReply }) {
  const [clientProfile, tgProfile, plansRes, remindersRes, optInRes, cloudCtx] = await Promise.all([
    safeDoCall(() => doState?.getClientProfile?.(userId, chatId)),
    safeDoCall(() => doState?.getTelegramUserProfile?.(userId)),
    safeDoCall(() => doState?.listClientPlans?.({ user_id: userId, chat_id: chatId, status: 'active', limit: 10 })),
    safeDoCall(() => doState?.listReminders?.({ userId, chatId, limit: 50 })),
    safeDoCall(() => (typeof doState?.getClientMemoryOptIn === 'function'
      ? doState.getClientMemoryOptIn(userId, chatId)
      : doState?.getMemoryOptIn?.(userId, chatId))),
    safeDoCall(() => doState?.getCloudExecutionContext?.({ user_id: userId, chat_id: chatId, task: '' })),
  ]);

  const { memoryOn, retentionDays } = resolveMemoryState(optInRes, clientProfile);
  const preferredName = sanitizeDisplaySnippet(
    clientProfile?.preferred_name || tgProfile?.display_name || clientProfile?.display_name || '',
    80,
  ) || '—';
  const preferredModel = sanitizeDisplaySnippet(
    clientProfile?.preferred_model || tgProfile?.preferred_model || '',
    80,
  ) || '—';
  const language = sanitizeDisplaySnippet(
    clientProfile?.preferred_lang
      || clientProfile?.language
      || cloudCtx?.profile?.language
      || tgProfile?.preferred_lang
      || tgProfile?.language
      || (arabic ? 'العربية (ar)' : 'English (en)'),
    40,
  ) || '—';
  const preferredFormat = sanitizeDisplaySnippet(
    clientProfile?.preferred_format || cloudCtx?.profile?.preferred_format || tgProfile?.preferred_format || '',
    24,
  ) || '—';
  const tzSource = {
    timezone: clientProfile?.timezone ?? cloudCtx?.profile?.timezone ?? tgProfile?.timezone,
    timezone_offset_min: clientProfile?.timezone_offset_min ?? cloudCtx?.profile?.timezone_offset_min ?? 0,
  };
  const timezone = resolveProfileTimezone(tzSource, 0).label;
  const interests = extractInterests(clientProfile, tgProfile);
  const memoryNotes = extractMemoryNoteLines(clientProfile?.memory_notes ?? tgProfile?.memory_notes)
    .map(note => sanitizeDisplaySnippet(note, 140))
    .filter(Boolean);
  const studyGoals = extractStudyGoals(clientProfile, cloudCtx, memoryNotes);
  const activePlansCount = plansRes != null
    ? countActivePlans(plansRes)
    : Math.max(0, Number(cloudCtx?.active_plans_count ?? 0) || 0);

  const replyText = formatProfileCard({
    preferredName,
    preferredModel,
    language,
    preferredFormat,
    timezone,
    memoryOn,
    retentionDays,
    interests,
    studyGoals,
    memoryNotes,
    activePlansCount,
    activeRemindersCount: countActiveReminders(remindersRes),
  }, { arabic });

  const delivered = await deliverReply(sendReply, env, chatId, replyText, threadId);
  return { handled: true, command: 'profile', delivered };
}

async function handleRememberCommand({ arg, env, doState, userId, chatId, threadId, arabic, sendReply }) {
  if (!arg) {
    const usageText = arabic
      ? 'الاستخدام: /remember <معلومة>\nمثال: /remember أحب الشرح المختصر بالأمثلة'
      : 'Usage: /remember <fact>\nExample: /remember I prefer concise code examples';
    const delivered = await deliverReply(sendReply, env, chatId, usageText, threadId);
    return { handled: true, command: 'remember', saved: false, delivered };
  }

  const deobfuscatedArg = String(arg).replace(BIDI_ZERO_WIDTH_RE, '').trim();
  const safeFact = sanitizeFactForStorage(arg);

  if (containsSensitiveSecret(deobfuscatedArg) || containsSensitiveSecret(safeFact)) {
    const secretRefusal = arabic
      ? 'حفاظاً على أمانك، لا يمكن حفظ الأسرار أو مفاتيح API أو الرموز أو كلمات المرور في ذاكرة المحادثة أبداً.'
      : 'For your security, secrets, API keys, tokens, and passwords must never be stored in chat memory.';
    const delivered = await deliverReply(sendReply, env, chatId, secretRefusal, threadId);
    return { handled: true, command: 'remember', saved: false, delivered };
  }

  if (!safeFact) {
    const emptyRefusal = arabic
      ? 'لم يتم العثور على نص صالح وآمن لحفظه. جرّب: /remember أحب الشرح المختصر بالأمثلة'
      : 'No valid safe text was found to save. Try: /remember I prefer concise code examples';
    const delivered = await deliverReply(sendReply, env, chatId, emptyRefusal, threadId);
    return { handled: true, command: 'remember', saved: false, delivered };
  }

  const [existing, optInRes] = await Promise.all([
    safeDoCall(() => doState?.getClientProfile?.(userId, chatId)),
    safeDoCall(() => (typeof doState?.getClientMemoryOptIn === 'function'
      ? doState.getClientMemoryOptIn(userId, chatId)
      : doState?.getMemoryOptIn?.(userId, chatId))),
  ]);
  if (hasExplicitMemoryOptOut(existing, optInRes)) {
    const optOutMsg = arabic
      ? 'الذاكرة السحابية متوقفة حالياً. قم بتفعيلها أولاً عبر /memory on ثم أعد إرسال /remember.'
      : 'Cloud memory is currently turned off. Run /memory on first, then try /remember again.';
    const delivered = await deliverReply(sendReply, env, chatId, optOutMsg, threadId);
    return { handled: true, command: 'remember', saved: false, optedOut: true, delivered };
  }
  const mergedNotes = mergeMemoryNotes(existing?.memory_notes, safeFact, MAX_MERGED_NOTES_CHARS);
  const now = Date.now();

  if (typeof doState?.setClientMemoryOptIn === 'function') {
    await safeDoCall(() => doState.setClientMemoryOptIn(userId, chatId, true));
  } else if (typeof doState?.setMemoryOptIn === 'function') {
    await safeDoCall(() => doState.setMemoryOptIn(userId, chatId, true));
  }

  await safeDoCall(() => doState?.upsertClientProfile?.({
    user_id: userId,
    chat_id: chatId,
    memory_opt_in: true,
    memory_notes: mergedNotes,
    updated_at: now,
  }));

  await safeDoCall(() => doState?.recordTelegramUserActivity?.({
    user_id: userId,
    chat_id: chatId,
    media_type: 'text',
    text: safeFact,
    timestamp: now,
  }));

  const displayFact = sanitizeDisplaySnippet(safeFact, 220) || safeFact.slice(0, 220);
  const confirmText = arabic
    ? `تم حفظ المعلومة في الذاكرة السحابية (24/7 Cloud SQLite):\n"${displayFact}"\nيمكنك عرض ملفك عبر /profile أو مسح بياناتك عبر /mydata delete.`
    : `Saved to 24/7 Cloud SQLite memory:\n"${displayFact}"\nView anytime with /profile or clear with /mydata delete.`;

  const delivered = await deliverReply(sendReply, env, chatId, confirmText, threadId);
  return { handled: true, command: 'remember', saved: true, delivered };
}

/**
 * Handle Telegram `/profile` and `/remember` commands backed by 24/7 Cloud SQLite.
 */
export async function handleTelegramDbCommand({
  text,
  env = {},
  doState = {},
  userId = '',
  chatId = '',
  threadId = null,
  arabic = false,
  isOwner: _isOwner = false,
  expectedBotUsername,
  sendReply,
} = {}) {
  const botUsername = expectedBotUsername === undefined ? env?.TELEGRAM_BOT_USERNAME : expectedBotUsername;
  const parsed = parseTelegramDbCommand(text, botUsername);
  if (!parsed) return { handled: false };

  if (parsed.command === 'profile') {
    return handleProfileCommand({ env, doState, userId, chatId, threadId, arabic, sendReply });
  }

  return handleRememberCommand({
    arg: parsed.arg,
    env,
    doState,
    userId,
    chatId,
    threadId,
    arabic,
    sendReply,
  });
}

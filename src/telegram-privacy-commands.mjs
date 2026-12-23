// Telegram privacy commands (/memory on|off|status, /mydata export|delete).
// Thin command handler over existing src/telegram-identity.mjs helpers so
// src/ingress.mjs stays strictly under its size ratchet.

import {
  DEFAULT_RETENTION_DAYS,
  buildTelegramPrivacyReply,
  resolveTelegramPrivacyState,
  shouldAutoSaveIdentity,
} from './telegram-identity.mjs';
import { commandSuffixAllowed } from './telegram-agents.mjs';

function normalizeCmdText(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
}

export function parseTelegramPrivacyCommand(text, expectedBotUsername) {
  const normalized = normalizeCmdText(text);
  const match = normalized.match(/^\/(memory|mydata)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!match || !commandSuffixAllowed(match[2], expectedBotUsername)) return null;

  const command = match[1].toLowerCase();
  const rawArg = String(match[3] ?? '').trim();
  const firstToken = rawArg.split(/\s+/)[0]?.toLowerCase() ?? '';

  if (command === 'memory') {
    if (!firstToken || firstToken === 'status') return { command, action: 'status', rawArg };
    if (firstToken === 'on' || firstToken === 'enable') return { command, action: 'on', rawArg };
    if (firstToken === 'off' || firstToken === 'disable') return { command, action: 'off', rawArg };
    return { command, action: 'unknown', rawArg };
  }

  if (firstToken === 'export') return { command, action: 'export', rawArg };
  if (firstToken === 'delete' || firstToken === 'erase' || firstToken === 'clear') {
    return { command, action: 'delete', rawArg };
  }
  if (!firstToken || firstToken === 'status') return { command, action: 'status', rawArg };
  return { command, action: 'unknown', rawArg };
}

function sanitizeExportedProfile(profile, userId, chatId) {
  const state = resolveTelegramPrivacyState(profile);
  if (!profile && !state.memoryEnabled) return {};
  return {
    user_id: userId ?? profile?.user_id ?? null,
    chat_id: chatId ?? profile?.chat_id ?? null,
    memory_opt_in: state.memoryEnabled,
    mode: state.mode,
    retention_days: state.retentionDays,
    preferred_name: profile?.preferred_name ?? null,
    preferred_model: profile?.preferred_model ?? null,
    onboarding_stage: profile?.onboarding_stage ?? null,
    digest_enabled: Boolean(profile?.digest_enabled),
  };
}

function privacyUsageText(command, arabic) {
  if (command === 'memory') {
    return arabic
      ? 'الاستخدام: /memory on لتفعيل الذاكرة الاختيارية · /memory off لإيقافها · /memory status لعرض الحالة.'
      : 'Usage: /memory on to enable opt-in memory · /memory off to disable · /memory status to check state.';
  }
  return arabic
    ? 'الاستخدام: /mydata export لتصدير بياناتك المحفوظة · /mydata delete لحذفها بالكامل.'
    : 'Usage: /mydata export to export stored data · /mydata delete to delete it completely.';
}

export function resolveTelegramPrivacyCommandSync(text, {
  profile = null,
  arabic = false,
  expectedBotUsername,
  retentionDays = DEFAULT_RETENTION_DAYS,
} = {}) {
  const parsed = parseTelegramPrivacyCommand(text, expectedBotUsername);
  if (!parsed) return null;

  if (parsed.action === 'unknown') {
    return {
      handled: true,
      command: parsed.command,
      action: 'unknown',
      persisted: false,
      privacyState: resolveTelegramPrivacyState(profile),
      text: privacyUsageText(parsed.command, arabic),
    };
  }

  if (parsed.command === 'memory' && parsed.action === 'on') {
    const nextProfile = { ...(profile ?? {}), memory_opt_in: true, retention_days: retentionDays };
    return {
      handled: true,
      command: 'memory',
      action: 'on',
      persisted: false,
      privacyState: resolveTelegramPrivacyState(nextProfile),
      text: buildTelegramPrivacyReply({ action: 'enable', arabic, profile: nextProfile, retentionDays }),
    };
  }

  if (parsed.command === 'memory' && parsed.action === 'off') {
    const nextProfile = { ...(profile ?? {}), memory_opt_in: false };
    return {
      handled: true,
      command: 'memory',
      action: 'off',
      persisted: false,
      privacyState: resolveTelegramPrivacyState(nextProfile),
      text: buildTelegramPrivacyReply({ action: 'disable', arabic, profile: nextProfile, retentionDays }),
    };
  }

  if (parsed.command === 'mydata' && parsed.action === 'export') {
    const exportedData = sanitizeExportedProfile(profile, profile?.user_id, profile?.chat_id);
    return {
      handled: true,
      command: 'mydata',
      action: 'export',
      persisted: false,
      exportedData,
      privacyState: resolveTelegramPrivacyState(profile),
      text: buildTelegramPrivacyReply({ action: 'export', arabic, profile, retentionDays, exportedData }),
    };
  }

  if (parsed.command === 'mydata' && parsed.action === 'delete') {
    const hadData = Boolean(profile && shouldAutoSaveIdentity(profile));
    return {
      handled: true,
      command: 'mydata',
      action: 'delete',
      persisted: false,
      deleted: hadData,
      privacyState: resolveTelegramPrivacyState(null),
      text: buildTelegramPrivacyReply({ action: 'delete', arabic, profile: null, retentionDays, deleted: hadData }),
    };
  }

  return {
    handled: true,
    command: parsed.command,
    action: 'status',
    persisted: false,
    privacyState: resolveTelegramPrivacyState(profile),
    text: buildTelegramPrivacyReply({ action: 'status', arabic, profile, retentionDays }),
  };
}

export async function handleTelegramPrivacyCommand(text, {
  userId = null,
  chatId = null,
  doState = null,
  profile = null,
  arabic = false,
  expectedBotUsername,
  retentionDays = DEFAULT_RETENTION_DAYS,
} = {}) {
  const parsed = parseTelegramPrivacyCommand(text, expectedBotUsername);
  if (!parsed) return null;

  if (parsed.action === 'unknown') {
    return {
      handled: true,
      command: parsed.command,
      action: 'unknown',
      persisted: false,
      privacyState: resolveTelegramPrivacyState(profile),
      text: privacyUsageText(parsed.command, arabic),
    };
  }

  const currentProfile = profile ?? (typeof doState?.getClientProfile === 'function' && userId && chatId
    ? await Promise.resolve().then(() => doState.getClientProfile(userId, chatId)).catch(() => null)
    : null);

  if (parsed.command === 'memory' && (parsed.action === 'on' || parsed.action === 'off')) {
    const enable = parsed.action === 'on';
    const nextProfile = {
      ...(currentProfile ?? {}),
      user_id: userId ?? currentProfile?.user_id ?? null,
      chat_id: chatId ?? currentProfile?.chat_id ?? null,
      memory_opt_in: enable,
      memory_enabled: enable,
      retention_days: retentionDays,
    };
    let persisted = false;
    if (typeof doState?.upsertClientProfile === 'function' && userId && chatId) {
      await Promise.resolve().then(() => doState.upsertClientProfile({
        user_id: userId,
        chat_id: chatId,
        memory_opt_in: enable,
        retention_days: retentionDays,
        ...(enable ? {} : { preferred_name: null, preferred_model: null, digest_enabled: false }),
      })).then(() => { persisted = true; }).catch(() => { persisted = false; });
    }
    return {
      handled: true,
      command: 'memory',
      action: parsed.action,
      persisted,
      privacyState: resolveTelegramPrivacyState(nextProfile),
      text: buildTelegramPrivacyReply({
        action: enable ? 'enable' : 'disable',
        arabic,
        profile: nextProfile,
        retentionDays,
      }),
    };
  }

  if (parsed.command === 'mydata' && parsed.action === 'export') {
    let exportedData = null;
    if (typeof doState?.exportClientData === 'function' && userId && chatId) {
      exportedData = await Promise.resolve().then(() => doState.exportClientData(userId, chatId)).catch(() => null);
    }
    if (!exportedData) {
      exportedData = sanitizeExportedProfile(currentProfile, userId, chatId);
    }
    return {
      handled: true,
      command: 'mydata',
      action: 'export',
      persisted: true,
      exportedData,
      privacyState: resolveTelegramPrivacyState(currentProfile),
      text: buildTelegramPrivacyReply({
        action: 'export',
        arabic,
        profile: currentProfile,
        retentionDays,
        exportedData,
      }),
    };
  }

  if (parsed.command === 'mydata' && parsed.action === 'delete') {
    let deleted = false;
    let persisted = false;
    if (typeof doState?.deleteClientData === 'function' && userId && chatId) {
      const res = await Promise.resolve().then(() => doState.deleteClientData(userId, chatId)).catch(() => null);
      deleted = Boolean(res?.deleted ?? res?.ok ?? res);
      persisted = true;
    } else if (typeof doState?.upsertClientProfile === 'function' && userId && chatId) {
      await Promise.resolve().then(() => doState.upsertClientProfile({
        user_id: userId,
        chat_id: chatId,
        memory_opt_in: false,
        preferred_name: null,
        preferred_model: null,
        digest_enabled: false,
      })).then(() => {
        persisted = true;
        deleted = Boolean(currentProfile);
      }).catch(() => { persisted = false; });
    } else {
      deleted = Boolean(currentProfile && shouldAutoSaveIdentity(currentProfile));
    }
    return {
      handled: true,
      command: 'mydata',
      action: 'delete',
      persisted,
      deleted,
      privacyState: resolveTelegramPrivacyState(null),
      text: buildTelegramPrivacyReply({
        action: 'delete',
        arabic,
        profile: null,
        retentionDays,
        deleted,
      }),
    };
  }

  return {
    handled: true,
    command: parsed.command,
    action: 'status',
    persisted: false,
    privacyState: resolveTelegramPrivacyState(currentProfile),
    text: buildTelegramPrivacyReply({ action: 'status', arabic, profile: currentProfile, retentionDays }),
  };
}

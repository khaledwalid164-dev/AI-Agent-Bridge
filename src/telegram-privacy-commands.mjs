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
import {
  deleteClientPrivacyData,
  ensurePrivacySchema,
  exportClientPrivacyData,
  getClientMemoryOptIn,
  setClientMemoryOptIn,
} from './client-privacy-store.mjs';

function hasSqlStorage(doState) {
  return Boolean(
    typeof doState?.exec === 'function'
    || typeof doState?.ctx?.storage?.sql?.exec === 'function'
    || typeof doState?.storage?.sql?.exec === 'function'
    || typeof doState?.sql?.exec === 'function',
  );
}

export async function canPersistTelegramIdentity({ doState = null, userId = null, chatId = null, isOwner = false } = {}) {
  if (isOwner) return true;
  if (!userId || !chatId || !doState) return false;
  if (typeof doState.getMemoryOptIn === 'function') {
    const res = await Promise.resolve().then(() => doState.getMemoryOptIn(userId, chatId)).catch(() => null);
    if (res && typeof res === 'object') return Boolean(res.opted_in ?? Number(res.memory_opt_in) === 1);
    return res === true || res === 1;
  }
  if (hasSqlStorage(doState)) {
    return getClientMemoryOptIn(doState, userId, chatId).opted_in;
  }
  if (typeof doState.getClientProfile === 'function') {
    const profile = await Promise.resolve().then(() => doState.getClientProfile(userId, chatId)).catch(() => null);
    return shouldAutoSaveIdentity(profile);
  }
  return false;
}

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

  if (hasSqlStorage(doState)) ensurePrivacySchema(doState);
  let currentProfile = profile ?? (typeof doState?.getClientProfile === 'function' && userId && chatId
    ? await Promise.resolve().then(() => doState.getClientProfile(userId, chatId)).catch(() => null)
    : null);
  if (!currentProfile && typeof doState?.getMemoryOptIn === 'function' && userId && chatId) {
    const opt = await Promise.resolve().then(() => doState.getMemoryOptIn(userId, chatId)).catch(() => null);
    if (opt) currentProfile = { user_id: userId, chat_id: chatId, ...opt };
  }

  if (parsed.command === 'memory' && (parsed.action === 'on' || parsed.action === 'off')) {
    const enable = parsed.action === 'on';
    let persisted = false;
    let storedProfile = null;
    let writeError = null;
    const isWriteOk = (res) => !(res === false || res?.ok === false || res?.persisted === false);
    if (typeof doState?.setMemoryOptIn === 'function' && userId && chatId) {
      try {
        storedProfile = await Promise.resolve(doState.setMemoryOptIn(userId, chatId, enable, { retentionDays }));
        persisted = isWriteOk(storedProfile);
        if (!persisted && storedProfile?.error) writeError = String(storedProfile.error).slice(0, 200);
      } catch (err) {
        persisted = false;
        writeError = String(err?.message ?? err).slice(0, 200);
      }
    } else if (hasSqlStorage(doState) && userId && chatId) {
      try {
        storedProfile = setClientMemoryOptIn(doState, userId, chatId, enable, { retentionDays });
        persisted = isWriteOk(storedProfile);
        if (!persisted && storedProfile?.error) writeError = String(storedProfile.error).slice(0, 200);
      } catch (err) {
        persisted = false;
        writeError = String(err?.message ?? err).slice(0, 200);
      }
    } else if (typeof doState?.upsertClientProfile === 'function' && userId && chatId) {
      try {
        storedProfile = await Promise.resolve(doState.upsertClientProfile({
          user_id: userId,
          chat_id: chatId,
          memory_opt_in: enable,
          retention_days: retentionDays,
          ...(enable ? {} : { preferred_name: null, preferred_model: null, digest_enabled: false }),
        }));
        persisted = isWriteOk(storedProfile);
        if (!persisted && storedProfile?.error) writeError = String(storedProfile.error).slice(0, 200);
      } catch (err) {
        persisted = false;
        writeError = String(err?.message ?? err).slice(0, 200);
      }
    }
    if (!persisted) {
      return {
        handled: true,
        ok: false,
        command: 'memory',
        action: parsed.action,
        persisted: false,
        ...(writeError ? { error: writeError } : {}),
        privacyState: resolveTelegramPrivacyState(currentProfile),
        text: arabic
          ? `تعذّر تحديث إعداد الذاكرة حالياً (${enable ? 'التفعيل' : 'الإيقاف'}). لم يتم تغيير حالتك المحفوظة. حاول مرة أخرى لاحقاً.`
          : `Could not update memory setting right now (${enable ? 'enable' : 'disable'}). Your saved privacy state was not changed. Please try again later.`,
      };
    }
    const nextProfile = {
      ...(currentProfile ?? {}),
      ...(storedProfile && typeof storedProfile === 'object' ? storedProfile : {}),
      user_id: userId ?? currentProfile?.user_id ?? null,
      chat_id: chatId ?? currentProfile?.chat_id ?? null,
      memory_opt_in: enable ? 1 : 0,
      memory_enabled: enable,
      retention_days: retentionDays,
    };
    return {
      handled: true,
      ok: true,
      command: 'memory',
      action: parsed.action,
      persisted: true,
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
    let handledByStore = false;
    let storeError = null;
    if (typeof doState?.exportClientData === 'function' && userId && chatId) {
      try {
        exportedData = await Promise.resolve().then(() => doState.exportClientData(userId, chatId));
        if (exportedData !== null && typeof exportedData === 'object') handledByStore = true;
      } catch (err) {
        storeError = err;
        handledByStore = false;
      }
    }
    if (!handledByStore && hasSqlStorage(doState) && userId && chatId) {
      try {
        exportedData = exportClientPrivacyData(doState, userId, chatId);
        handledByStore = true;
      } catch (err) {
        storeError = err;
        handledByStore = false;
      }
    }
    if (storeError) {
      return {
        handled: true,
        ok: false,
        command: 'mydata',
        action: 'export',
        persisted: false,
        error: String(storeError?.message ?? storeError).slice(0, 200),
        privacyState: resolveTelegramPrivacyState(currentProfile),
        text: arabic
          ? 'تعذّر تصدير بياناتك المحفوظة حالياً بسبب خطأ في التخزين. يرجى المحاولة مرة أخرى عبر /mydata export لاحقاً.'
          : 'Could not export your stored data right now due to a storage error. Please try /mydata export again later.',
      };
    }
    if (!handledByStore) {
      exportedData = sanitizeExportedProfile(currentProfile, userId, chatId);
    }
    if (
      exportedData
      && typeof exportedData === 'object'
      && exportedData.profile === null
      && exportedData.telegram_user === null
      && (!Array.isArray(exportedData.memory_notes) || exportedData.memory_notes.length === 0)
      && (!Array.isArray(exportedData.conversation_turns) || exportedData.conversation_turns.length === 0)
      && exportedData.chat_context === null
      && (!Array.isArray(exportedData.reminders) || exportedData.reminders.length === 0)
    ) {
      exportedData = {};
    }
    return {
      handled: true,
      ok: true,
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
    let ok = false;
    let partial = false;
    let remaining = 0;
    let counts = null;
    let failedTables = [];
    let deleteError = null;
    const applyDeleteResult = (res) => {
      if (res === null || res === undefined || res === false) {
        ok = false;
        persisted = false;
        deleted = false;
        deleteError = deleteError ?? 'delete_unavailable';
        return;
      }
      if (typeof res === 'object') {
        counts = res.counts ?? null;
        remaining = Number(res.remaining ?? 0) || 0;
        failedTables = Array.isArray(res.failed_tables) ? res.failed_tables : [];
        partial = Boolean(res.partial);
        if (res.error) deleteError = String(res.error).slice(0, 200);
        const failed = res.ok === false || partial || remaining > 0 || failedTables.length > 0;
        ok = !failed;
        persisted = ok;
        deleted = ok && Boolean(res.deleted ?? res.ok ?? false);
        return;
      }
      ok = true;
      persisted = true;
      deleted = Boolean(res);
    };

    if (typeof doState?.deleteClientData === 'function' && userId && chatId) {
      try {
        const res = await Promise.resolve(doState.deleteClientData(userId, chatId));
        applyDeleteResult(res);
      } catch (err) {
        ok = false;
        persisted = false;
        deleted = false;
        deleteError = String(err?.message ?? err).slice(0, 200);
      }
    } else if (hasSqlStorage(doState) && userId && chatId) {
      try {
        const res = deleteClientPrivacyData(doState, userId, chatId);
        applyDeleteResult(res);
      } catch (err) {
        ok = false;
        persisted = false;
        deleted = false;
        deleteError = String(err?.message ?? err).slice(0, 200);
      }
    } else if (typeof doState?.upsertClientProfile === 'function' && userId && chatId) {
      try {
        const res = await Promise.resolve(doState.upsertClientProfile({
          user_id: userId,
          chat_id: chatId,
          memory_opt_in: false,
          preferred_name: null,
          preferred_model: null,
          digest_enabled: false,
        }));
        if (res === false || res?.ok === false || res?.persisted === false) {
          ok = false;
          persisted = false;
          deleted = false;
        } else {
          ok = true;
          persisted = true;
          deleted = Boolean(currentProfile);
        }
      } catch (err) {
        ok = false;
        persisted = false;
        deleted = false;
        deleteError = String(err?.message ?? err).slice(0, 200);
      }
    } else {
      ok = false;
      persisted = false;
      deleted = false;
      deleteError = 'storage_unavailable';
    }
    if (!ok || !persisted) {
      const detail = failedTables.length ? ` (${failedTables.join(', ')})` : '';
      const text = partial || remaining > 0
        ? (arabic
          ? `تعذّر إكمال حذف جميع بياناتك (حذف جزئي — لا تزال بعض السجلات محفوظة${detail}). يرجى إعادة المحاولة عبر /mydata delete لاحقاً.`
          : `Could not completely delete your stored data (partial deletion — ${remaining || 'some'} record(s) remain${detail}). Please try /mydata delete again later.`)
        : (arabic
          ? `تعذّر حذف بياناتك المحفوظة حالياً بسبب خطأ في التخزين${detail}. قد تبقى بياناتك محفوظة — يرجى المحاولة عبر /mydata delete لاحقاً.`
          : `Could not delete your stored data right now due to a storage failure${detail}. Your data may still be stored — please try /mydata delete again later.`);
      return {
        handled: true,
        ok: false,
        command: 'mydata',
        action: 'delete',
        persisted: false,
        deleted: false,
        partial: Boolean(partial || remaining > 0),
        remaining,
        ...(failedTables.length ? { failed_tables: failedTables } : {}),
        ...(deleteError ? { error: deleteError } : {}),
        ...(counts ? { counts } : {}),
        privacyState: resolveTelegramPrivacyState(currentProfile),
        text,
      };
    }
    return {
      handled: true,
      ok: Boolean(persisted),
      command: 'mydata',
      action: 'delete',
      persisted,
      deleted,
      ...(counts ? { counts } : {}),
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

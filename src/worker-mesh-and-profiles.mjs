// Extracted from src/worker.mjs (Wave 35 modularization):
// Domain mixin for Telegram user activity/analytics/context, decentralized mesh consensus,
// live chat catchup, provider health, reminders, client profiles & plans.
// Zero circular dependencies — never imports from ./worker.mjs.
import { countReminders, createReminder, deleteReminder, ensureRemindersSchema, listAmbiguousReminders, listReminders, resolveAmbiguousReminder } from './telegram-reminders.mjs';
import { formatPostLiveChatResult, queryLiveChatCatchup, readLiveChatPrunedFloor } from './worker-wave13-sync.mjs';
import { purgeUserTelegramInbox } from './telegram-inbox.mjs';
import { redactSensitiveText } from './security.mjs';
import { loadDurableChatContext, recordDurableChatTurn } from './telegram-context-durable.mjs';
import { isProfileWriteNoop, queryTelegramUserAnalytics, readDurableMetricCount } from './do-quota-guard.mjs';
import { deleteClientPrivacyData, executeUpsertClientProfile, exportClientPrivacyData, getClientMemoryOptIn, normalizeClientProfileRow, setClientMemoryOptIn } from './worker-quota-maintenance.mjs';
import { classifyCadencePersonalization, classifyTopic, decayAndBoostScore, extractAutoMemorySignals, extractPersonalizationInterests, isExplicitMemoryPreference, rankMemoryNotes } from './personalization.mjs';
import { classifyLifeCategories, recommendModelForUser, createClientMemoryNote, sanitizeExtractedMemory, scrubSensitiveUserContext, renderClientAnalyticsReport, renderPersonalAnalyticsReport } from './client-intelligence.mjs';
import { updateLatencyEwma } from './llm-mesh.mjs';
import { CROSS_CHANNELS, ONBOARDING_STAGES, PROTOTYPE_POISON_KEYS, clampInt, maskPhone, safeJsonParse } from './worker-helpers.mjs';
import { decideMeshClaim, diffDigests, evaluateMeshConsensus, isMeshConsensusEnabled, meshAttributionLabel, meshContentHash, meshDedupKey, meshDigest, meshParticipants, planMeshRouting, verifyMeshEnvelope } from './mesh-consensus.mjs';
import { sanitizeConversationContent } from './worker-gates.mjs';

const MAX_CONVERSATION_TURNS_PER_CHAT = 40;
const MAINTENANCE_ALARM_MS = 6 * 60 * 60 * 1000;
const CLIENT_ALARMS_INTERVAL_MS = 60_000;

export function withMeshAndProfiles(Base) {
  return class extends Base {
  recordTelegramUserActivity(activity = {}) {
    const userId = String(activity.user_id ?? '').slice(0, 128);
    const chatId = String(activity.chat_id ?? '').slice(0, 128);
    if (!userId || !chatId) throw new Error('telegram user_id and chat_id are required');
    if (activity.guestGuard === true && !getClientMemoryOptIn(this.ctx.storage.sql, userId, chatId).memory_opt_in) return { skipped: true, reason: 'guest_mode_no_opt_in', memory_opt_in: false };
    const now = Number.isFinite(activity.timestamp) ? Math.trunc(activity.timestamp) : Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const mediaType = ['text', 'photo', 'voice', 'audio', 'video', 'video_note', 'document', 'sticker'].includes(activity.media_type) ? activity.media_type : 'text';
    const handleMasked = typeof activity.handle_masked === 'string' ? activity.handle_masked.slice(0, 64) : 'unknown';
    const telegramNumber = String(activity.telegram_number ?? userId).slice(0, 128);
    const displayName = String(activity.display_name ?? '').trim().slice(0, 160) || (activity.username ? `@${String(activity.username).replace(/^@/, '').slice(0, 64)}` : telegramNumber);
    const phoneNumber = typeof activity.phone_number === 'string' && activity.phone_number.trim() ? activity.phone_number.trim().slice(0, 64) : null;
    const text = String(activity.text ?? '').slice(0, 12000);
    const topicSafeText = scrubSensitiveUserContext(text).replace(/\[(?:EMAIL|PHONE)_\d+\]|\[REDACTED\]/g, ' ');
    const categories = classifyLifeCategories(text, mediaType);
    // N140: cap topics per message (top-8 by score) — each topic costs
    // writes in two interest tables; a 12k-char message must not mint
    // unbounded rows-written.
    const topics = extractPersonalizationInterests(topicSafeText).map(item => ({
      ...item,
      category: item.category && item.category !== 'general' ? item.category : (categories[0] ?? 'General'),
    })).sort((a, b) => Number(b.score || 0) - Number(a.score || 0)).slice(0, 8);
    const eventId = String(activity.event_id ?? `tg-${userId}-${chatId}-${now}`).slice(0, 160);
    const activityResult = this.tx(() => {
      const existing = this.ctx.storage.sql.exec('SELECT * FROM telegram_users WHERE user_id=? AND chat_id=?', userId, chatId).toArray()[0];
      // dot quota follow-up: snapshot digest eligibility BEFORE this
      // activity writes, in one PK lookup, so the alarm is re-evaluated
      // only on a meaningful transition (below) instead of running the
      // full reconcileAlarm MIN() sweep on every Telegram message.
      // Eligibility mirrors reconcileAlarm/processClientAlarms exactly:
      // profile digest_enabled=1 AND telegram_users row AND a recent
      // (90d) interest. Activity never writes digest_enabled/cadence/
      // last_digest_at/digest_next_attempt_at, so the deadline can only
      // move when eligibility itself flips (or is already overdue).
      const digestBefore = this.ctx.storage.sql.exec(
        `SELECT p.digest_enabled AS digest_enabled, p.digest_cadence_hours AS digest_cadence_hours,
                p.last_digest_at AS last_digest_at, p.digest_next_attempt_at AS digest_next_attempt_at,
                EXISTS(SELECT 1 FROM telegram_user_interests i
                       WHERE i.user_id=p.user_id AND i.chat_id=p.chat_id AND i.last_seen_at>=?) AS recent_interest
         FROM client_profiles p WHERE p.user_id=? AND p.chat_id=?`,
        now - 90 * 24 * 60 * 60 * 1000, userId, chatId,
      ).toArray()[0] ?? null;
      const eligibleBefore = Boolean(existing && digestBefore
        && Number(digestBefore.digest_enabled) === 1 && Number(digestBefore.recent_interest) === 1);
      const newDay = !existing || existing.last_active_day !== day;
      const isEmptyText = !text.trim();
      if (existing && this._quotaGuard.shouldCoalesceUserStats({ userId, chatId, now, isEmptyText, hasMedia: mediaType !== 'text', hasNameOrPhone: Boolean(phoneNumber || activity.preferred_name), isNewDay: newDay, isNewUser: false })) {
        return {
          activity_status: existing.activity_status, message_count: Number(existing.message_count ?? 0), active_days_count: Number(existing.active_days_count ?? 0),
          digest_eligible_before: eligibleBefore, digest_eligible_after: eligibleBefore, digest_deadline: null, coalesced: true,
        };
      }
      const activeDays = Number(existing?.active_days_count ?? 0) + (newDay ? 1 : 0);
      const streak = newDay && existing?.last_active_day === new Date(now - 86400000).toISOString().slice(0, 10)
        ? Number(existing.streak_days ?? 0) + 1
        : newDay ? 1 : Number(existing?.streak_days ?? 0);
      const messageCount = Number(existing?.message_count ?? 0) + 1;
      const formats = safeJsonParse(existing?.preferred_formats_json, {});
      formats[mediaType] = Number(formats[mediaType] ?? 0) + 1;
      const user = { last_seen_at: now, active_days_count: activeDays, streak_days: streak, message_count: messageCount };
      const activityStatus = classifyCadencePersonalization(user, now);
      this.ctx.storage.sql.exec(
        `INSERT INTO telegram_users(user_id,chat_id,handle_masked,first_seen_at,last_seen_at,message_count,active_days_count,last_active_day,streak_days,activity_status,preferred_formats_json,updated_at,display_name,telegram_number,phone_number)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET handle_masked=excluded.handle_masked,last_seen_at=excluded.last_seen_at,message_count=excluded.message_count,active_days_count=excluded.active_days_count,last_active_day=excluded.last_active_day,streak_days=excluded.streak_days,activity_status=excluded.activity_status,preferred_formats_json=excluded.preferred_formats_json,updated_at=excluded.updated_at,display_name=excluded.display_name,telegram_number=excluded.telegram_number,phone_number=COALESCE(excluded.phone_number,telegram_users.phone_number)`,
        userId, chatId, handleMasked, existing?.first_seen_at ?? now, now, messageCount, activeDays, day, streak, activityStatus, JSON.stringify(formats), now, displayName, telegramNumber, phoneNumber,
      );
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO telegram_user_events(id,user_id,chat_id,media_type,topics_json,created_at) VALUES(?,?,?,?,?,?)', eventId, userId, chatId, mediaType, JSON.stringify(topics.map(topic => topic.topic)), now);
      for (const topic of topics) {
        const previous = this.ctx.storage.sql.exec('SELECT score,last_seen_at FROM telegram_user_interests WHERE user_id=? AND chat_id=? AND topic=?', userId, chatId, topic.topic).toArray()[0];
        const daysInactive = previous ? Math.max(0, (now - Number(previous.last_seen_at)) / 86400000) : 0;
        const score = decayAndBoostScore({ score: Number(previous?.score ?? 0), daysInactive, boost: topic.score, cap: 5 });
        this.ctx.storage.sql.exec(
          `INSERT INTO telegram_user_interests(user_id,chat_id,topic,category,score,hit_count,last_seen_at) VALUES(?,?,?,?,?,?,?)
           ON CONFLICT(user_id,chat_id,topic) DO UPDATE SET score=excluded.score,hit_count=telegram_user_interests.hit_count+1,last_seen_at=excluded.last_seen_at,category=excluded.category`,
          userId, chatId, topic.topic, topic.category, score, 1, now,
        );
      }
      if (activity.language_code) {
        const langChanged = this.ctx.storage.sql.exec(
          `INSERT INTO user_preferences(channel,user_id,language,updated_at) VALUES(?,?,?,?) ON CONFLICT(channel,user_id) DO UPDATE SET language=COALESCE(user_preferences.language,excluded.language),updated_at=excluded.updated_at WHERE user_preferences.language IS NULL AND excluded.language IS NOT NULL`,
          'telegram', userId, String(activity.language_code).slice(0, 16), new Date(now).toISOString(),
        );
        if (!langChanged.rowsWritten) this._quotaGuard.recordPrefNoop();
      }
      this.recordCrossChannelActivity({ channel: 'telegram', source: 'telegram', user_id: userId, text, topics, language_code: activity.language_code, event_id: eventId }, { inTransaction: true, nowMs: now });
      const profile = this.ctx.storage.sql.exec('SELECT * FROM client_profiles WHERE user_id=? AND chat_id=?', userId, chatId).toArray()[0];
      const recommendation = recommendModelForUser({ ...profile, display_name: displayName, preferred_lang: activity.language ?? activity.language_code }, categories);
      const extractedName = String(activity.preferred_name ?? '').trim().slice(0, 80) || null;
      if (isProfileWriteNoop(profile, { extractedName, recommendedModel: recommendation.model })) {
        this._quotaGuard.recordProfileNoop();
      } else {
        this.ctx.storage.sql.exec(`INSERT INTO client_profiles(user_id,chat_id,preferred_name,preferred_model,first_use_notified_at,onboarding_stage,updated_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET
          preferred_name=COALESCE(client_profiles.preferred_name,excluded.preferred_name),
          preferred_model=COALESCE(client_profiles.preferred_model,excluded.preferred_model),
          first_use_notified_at=COALESCE(client_profiles.first_use_notified_at,excluded.first_use_notified_at),
          onboarding_stage=CASE WHEN client_profiles.onboarding_stage='new' THEN excluded.onboarding_stage ELSE client_profiles.onboarding_stage END,
          updated_at=excluded.updated_at`, userId, chatId, extractedName, recommendation.model, now, 'active', now);
      }
      const memoryText = sanitizeExtractedMemory(text, 1000);
      if (memoryText && text.length <= 1000 && isExplicitMemoryPreference(memoryText)) { // N140 + C29 Arabic triggers
        const note = createClientMemoryNote({ user_id: userId, chat_id: chatId, content: memoryText, memory_type: 'semantic', created_at: now });
        if (note.content) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO client_memory_notes(id,user_id,chat_id,memory_type,content,content_hash,confidence_score,trust_level,is_verified,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', note.id, note.user_id, note.chat_id, note.memory_type, note.content, note.content_hash, note.confidence_score, note.trust_level, note.is_verified, note.created_at, note.expires_at);
      }
      const signals = extractAutoMemorySignals(text);
      if (signals.preferredFormat) {
        this.ctx.storage.sql.exec('INSERT INTO user_preferences(channel,user_id,preferred_format,updated_at) VALUES(?,?,?,?) ON CONFLICT(channel,user_id) DO UPDATE SET preferred_format=excluded.preferred_format,updated_at=excluded.updated_at', 'telegram', userId, signals.preferredFormat, new Date(now).toISOString());
      }
      if (signals.tzOffsetMin != null) {
        this.ctx.storage.sql.exec('INSERT INTO client_profiles(user_id,chat_id,timezone_offset_min,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET timezone_offset_min=excluded.timezone_offset_min,updated_at=excluded.updated_at', userId, chatId, signals.tzOffsetMin, now);
      }
      const studyGoal = signals.studyGoal || (activity.study_goal ? sanitizeExtractedMemory(String(activity.study_goal), 120) : null);
      if (studyGoal) {
        const gNote = createClientMemoryNote({ user_id: userId, chat_id: chatId, content: `study_goal: ${studyGoal}`, memory_type: 'semantic', created_at: now });
        const hasDup = !gNote.content || this.ctx.storage.sql.exec('SELECT 1 FROM client_memory_notes WHERE user_id=? AND chat_id=? AND content_hash=? LIMIT 1', userId, chatId, gNote.content_hash).toArray().length > 0;
        const gCount = hasDup ? 10 : (this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM client_memory_notes WHERE user_id=? AND chat_id=? AND content LIKE 'study_goal:%'", userId, chatId).toArray()[0]?.n ?? 0);
        if (!hasDup && gCount < 10) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO client_memory_notes(id,user_id,chat_id,memory_type,content,content_hash,confidence_score,trust_level,is_verified,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', gNote.id, gNote.user_id, gNote.chat_id, gNote.memory_type, gNote.content, gNote.content_hash, gNote.confidence_score, gNote.trust_level, gNote.is_verified, gNote.created_at, gNote.expires_at);
      }
      const trimmedTurn = text.trim();
      const isInternalPlaceholder = !trimmedTurn
        || /^\/(?:start|interests|preferences|recommend|mute)\b/i.test(trimmedTurn)
        || /^\[(?:media|voice|audio|photo|video|document|sticker|internal)\]$/i.test(trimmedTurn);
      if (!isInternalPlaceholder || activity.media_ref) {
        this.recordConversationTurn({
          id: `${eventId}-user`,
          user_id: userId,
          chat_id: chatId,
          role: 'user',
          content: isInternalPlaceholder ? (activity.task_text || '') : trimmedTurn,
          task_text: activity.task_text ?? null,
          media_ref: activity.media_ref ?? null,
          message_id: activity.message_id ?? null,
          provider: 'telegram',
          execution_plane: 'telegram-ingress',
          created_at: now,
        }, { inTransaction: true });
      }
      this._quotaGuard.markUserStatsWritten(userId, chatId, now);
      // After-state: user+profile rows now exist (digest_enabled keeps
      // its stored value, default 1 for a fresh profile); a recent
      // interest exists iff one already did or this message minted one.
      const digestEnabledAfter = digestBefore ? Number(digestBefore.digest_enabled) === 1 : true;
      const eligibleAfter = digestEnabledAfter
        && (topics.length > 0 || Number(digestBefore?.recent_interest ?? 0) === 1);
      const digestDeadline = !eligibleAfter ? null
        : digestBefore?.digest_next_attempt_at != null ? Number(digestBefore.digest_next_attempt_at)
        : digestBefore?.last_digest_at != null
          ? Number(digestBefore.last_digest_at) + Math.max(1, Number(digestBefore.digest_cadence_hours ?? 24)) * 3600000
          : now + CLIENT_ALARMS_INTERVAL_MS;
      return {
        activity_status: activityStatus, message_count: messageCount, active_days_count: activeDays,
        digest_eligible_before: eligibleBefore, digest_eligible_after: eligibleAfter, digest_deadline: digestDeadline,
      };
    });
    // dot quota follow-up: re-arm ONLY on a meaningful transition —
    // ineligible -> eligible (first activity with topics, stale-interest
    // revival, first topic after topic-less messages) — so a newly
    // eligible profile is scheduled immediately (N141), while steady-
    // state activity and digest-off profiles cost zero reconcile scans.
    // An already-eligible profile whose deadline is overdue (alarm
    // consumed without clearing it) re-arms at most once per client-
    // alarms interval per DO instance: bounded, never per-message.
    const transition = !activityResult.digest_eligible_before && activityResult.digest_eligible_after;
    const overdueCoalesce = activityResult.digest_eligible_before && activityResult.digest_eligible_after
      && activityResult.digest_deadline != null && activityResult.digest_deadline <= now
      && now - (this._lastActivityReconcileAt ?? -Infinity) >= CLIENT_ALARMS_INTERVAL_MS;
    if (transition || overdueCoalesce) {
      this._lastActivityReconcileAt = now;
      this.ctx.waitUntil?.(this.scheduleMaintenance(now).catch(() => {}));
    }
    return { ...activityResult, digest_rearm: Boolean(transition || overdueCoalesce) };
  }

  recordConversationTurn(
    { id = null, user_id, chat_id, role, content, task_text = null, media_ref = null, message_id = null, provider = null, execution_plane = null, created_at = Date.now() } = {},
    { inTransaction = false } = {},
  ) {
    const userId = String(user_id ?? '').trim().slice(0, 128);
    const chatId = String(chat_id ?? '').trim().slice(0, 128);
    if (!userId || !chatId) return { recorded: false, reason: 'missing_identity' };
    if (role !== 'user' && role !== 'assistant') return { recorded: false, reason: 'invalid_role' };
    const cleanContent = sanitizeConversationContent(content, this.sensitiveValues, 4000);
    if (!cleanContent && !media_ref && !task_text) return { recorded: false, reason: 'empty_content' };
    const turnId = String(id || crypto.randomUUID()).slice(0, 160);
    const safeProvider = provider ? String(provider).trim().slice(0, 80) : null;
    const safePlane = execution_plane ? String(execution_plane).trim().slice(0, 80) : null;
    const createdAt = Number.isFinite(Number(created_at)) ? Math.trunc(Number(created_at)) : Date.now();
    const apply = () => {
      let insertedRows = 0;
      if (cleanContent) {
        const inserted = this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO conversation_turns(id,user_id,chat_id,role,content,provider,execution_plane,created_at) VALUES(?,?,?,?,?,?,?,?)',
          turnId, userId, chatId, role, cleanContent, safeProvider, safePlane, createdAt,
        );
        insertedRows = inserted.rowsWritten;
        if (insertedRows > 0) {
          this.ctx.storage.sql.exec(
            `DELETE FROM conversation_turns WHERE user_id=? AND chat_id=? AND id NOT IN (SELECT id FROM conversation_turns WHERE user_id=? AND chat_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
            userId, chatId, userId, chatId, MAX_CONVERSATION_TURNS_PER_CHAT,
          );
        }
      }
      recordDurableChatTurn(this.ctx.storage.sql, { userId, chatId, role, text: cleanContent, task: task_text, media: media_ref, messageId: message_id, now: createdAt, sensitiveValues: this.sensitiveValues });
      return { recorded: insertedRows > 0 || Boolean(media_ref || task_text), id: turnId, user_id: userId, chat_id: chatId, role };
    };
    return inTransaction ? apply() : this.tx(apply);
  }

  getRecentConversationTurns(userId, chatId, limit = 8) {
    const safeUserId = String(userId ?? '').trim().slice(0, 128);
    const safeChatId = String(chatId ?? '').trim().slice(0, 128);
    if (!safeUserId || !safeChatId) return [];
    const safeLimit = clampInt(limit, 8, 1, MAX_CONVERSATION_TURNS_PER_CHAT);
    return this.ctx.storage.sql.exec(
      'SELECT role, content, provider, execution_plane, created_at FROM conversation_turns WHERE user_id=? AND chat_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      safeUserId, safeChatId, safeLimit,
    ).toArray().reverse();
  }

  getCloudExecutionContext({ user_id, chat_id, task = '' } = {}) {
    const userId = String(user_id ?? '').trim().slice(0, 128);
    const chatId = String(chat_id ?? '').trim().slice(0, 128);
    if (!userId || !chatId) return null;
    const now = Date.now();
    const clientProfile = this.ctx.storage.sql.exec(
      'SELECT preferred_name, preferred_model, onboarding_stage, digest_enabled, timezone_offset_min FROM client_profiles WHERE user_id=? AND chat_id=?',
      userId, chatId,
    ).toArray()[0] ?? null;
    const telegramUser = this.ctx.storage.sql.exec(
      'SELECT display_name, activity_status FROM telegram_users WHERE user_id=? AND chat_id=?',
      userId, chatId,
    ).toArray()[0] ?? null;
    const userPref = this.ctx.storage.sql.exec(
      'SELECT language, preferred_format FROM user_preferences WHERE channel=? AND user_id=?',
      'telegram', userId,
    ).toArray()[0] ?? null;
    const interests = this.ctx.storage.sql.exec(
      'SELECT topic, category, score, hit_count FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC, last_seen_at DESC LIMIT 6',
      userId, chatId,
    ).toArray().map(item => ({
      ...item,
      topic: scrubSensitiveUserContext(String(item.topic ?? '')),
    }));
    const recentNotes = this.ctx.storage.sql.exec(
      'SELECT id, memory_type, content, confidence_score, is_verified, created_at FROM client_memory_notes WHERE user_id=? AND chat_id=? AND (expires_at IS NULL OR expires_at>?) ORDER BY is_verified DESC, created_at DESC, confidence_score DESC LIMIT 16',
      userId, chatId, now,
    ).toArray();
    const rawNotes = [...new Map(recentNotes.map(n => [n.id || n.content, n])).values()];
    const memoryNotes = rankMemoryNotes(rawNotes, task, 6)
      .map(note => {
        const clean = scrubSensitiveUserContext(redactSensitiveText(sanitizeExtractedMemory(note.content, 400), this.sensitiveValues, 400).trim());
        return clean ? { ...note, content: clean } : null;
      })
      .filter(Boolean);
    const recentTurns = this.getRecentConversationTurns(userId, chatId, 18).map(turn => ({
      ...turn,
      content: scrubSensitiveUserContext(String(turn.content ?? '')),
    }));
    const activePlansCount = Number(this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM client_plans WHERE user_id=? AND chat_id=? AND status='active'", userId, chatId).toArray()[0]?.n ?? 0);
    const profile = (clientProfile || telegramUser || userPref)
      ? {
          user_id: userId,
          chat_id: chatId,
          preferred_name: clientProfile?.preferred_name ? scrubSensitiveUserContext(redactSensitiveText(clientProfile.preferred_name, this.sensitiveValues, 80)) : null,
          display_name: telegramUser?.display_name ? scrubSensitiveUserContext(redactSensitiveText(telegramUser.display_name, this.sensitiveValues, 160)) : null,
          preferred_model: clientProfile?.preferred_model ?? null,
          timezone_offset_min: clientProfile?.timezone_offset_min ?? 0,
          ...(telegramUser?.activity_status ? { activity_status: telegramUser.activity_status } : {}),
          ...(userPref?.language ? { language: userPref.language } : {}),
          ...(userPref?.preferred_format ? { preferred_format: userPref.preferred_format } : {}),
        }
      : null;
    const durable = loadDurableChatContext(this.ctx.storage.sql, { userId, chatId, currentText: task, now });
    return {
      profile,
      interests,
      memory_notes: memoryNotes,
      recent_turns: recentTurns.length ? recentTurns : durable.recent_turns,
      conversation_summary: durable.summary,
      active_tasks: durable.active_tasks,
      durable_media_refs: durable.media_refs,
      active_plans_count: activePlansCount,
    };
  }

  recordCrossChannelActivity(activity = {}, { inTransaction = false, nowMs = Date.now() } = {}) {
    const channel = String(activity.channel ?? activity.source ?? 'telegram').toLowerCase().trim();
    const userId = String(activity.user_id ?? '').trim().slice(0, 128);
    if (!userId || !CROSS_CHANNELS.has(channel)) return { recorded: false, reason: 'invalid_user_or_channel' };
    if (this._quotaGuard.shouldCoalesceCrossChannel(channel, userId, activity.event_id, nowMs)) {
      return { recorded: true, channel, user_id: userId, coalesced: true };
    }
    this._quotaGuard.markCrossChannelWritten(channel, userId, activity.event_id, nowMs);
    const source = String(activity.source ?? channel).trim().slice(0, 80);
    const sentiment = String(activity.sentiment ?? 'like').trim().slice(0, 24);
    const confidence = Number.isFinite(Number(activity.confidence)) ? Number(activity.confidence) : 0.6;
    const nowIso = new Date(nowMs).toISOString();
    const rawTopics = Array.isArray(activity.topics) && activity.topics.length
      ? activity.topics
      : activity.topic
        ? [{ topic: scrubSensitiveUserContext(String(activity.topic)).trim().toLowerCase().slice(0, 120), category: classifyTopic(String(activity.topic)), score: Number(activity.score || 1) }]
        : extractPersonalizationInterests(scrubSensitiveUserContext(String(activity.text ?? '').slice(0, 12000)).replace(/\[(?:EMAIL|PHONE)_\d+\]|\[REDACTED\]/g, ' '));
    const apply = () => {
      if (activity.language_code) {
        const langUpd = this.ctx.storage.sql.exec(
          `INSERT INTO user_preferences(channel,user_id,language,updated_at) VALUES(?,?,?,?) ON CONFLICT(channel,user_id) DO UPDATE SET language=COALESCE(user_preferences.language,excluded.language),updated_at=excluded.updated_at WHERE user_preferences.language IS NULL AND excluded.language IS NOT NULL`,
          channel, userId, String(activity.language_code).slice(0, 16), nowIso,
        );
        if (!langUpd.rowsWritten) this._quotaGuard.recordPrefNoop();
      }
      const saved = [];
      for (const item of [...rawTopics].sort((a,b)=>Number(b?.score||0)-Number(a?.score||0)).slice(0, 8)) { // N140 cap
        const topic = String(item?.topic ?? '').trim().toLowerCase().slice(0, 120);
        if (!topic) continue;
        const category = String(item?.category || classifyTopic(topic)).slice(0, 64);
        const existing = this.ctx.storage.sql.exec('SELECT score,last_seen_at FROM cross_channel_interests WHERE channel=? AND user_id=? AND topic=?', channel, userId, topic).toArray()[0];
        if (this._quotaGuard.shouldSkipCappedInterest({ score: existing?.score ?? 0, lastSeenAt: existing?.last_seen_at, now: nowMs })) {
          saved.push({ topic, category, score: Number(existing.score) });
          continue;
        }
        const daysInactive = existing ? Math.max(0, (nowMs - Date.parse(existing.last_seen_at || nowIso)) / 86400000) : 0;
        const score = decayAndBoostScore({ score: Number(existing?.score || 0), daysInactive, boost: Number(item?.score ?? 1), cap: 5 });
        this.ctx.storage.sql.exec(
          `INSERT INTO cross_channel_interests(channel,user_id,topic,category,score,hit_count,confidence,source,sentiment,last_seen_at) VALUES(?,?,?,?,?,1,?,?,?,?)
           ON CONFLICT(channel,user_id,topic) DO UPDATE SET category=excluded.category,score=excluded.score,hit_count=cross_channel_interests.hit_count+1,confidence=excluded.confidence,source=excluded.source,sentiment=excluded.sentiment,last_seen_at=excluded.last_seen_at`,
          channel, userId, topic, category, score, confidence, source, sentiment, nowIso,
        );
        saved.push({ topic, category, score });
      }
      return { recorded: true, channel, user_id: userId, topics: saved };
    };
    return inTransaction ? apply() : this.tx(apply);
  }

  getTelegramUserAnalytics(opts = {}) {
    return queryTelegramUserAnalytics(this.ctx.storage.sql, opts);
  }

  getTelegramUserProfile(userId) {
    const row = this.ctx.storage.sql.exec(`SELECT user_id,chat_id,handle_masked,display_name,telegram_number,phone_number,first_seen_at,last_seen_at,message_count,active_days_count,streak_days,activity_status,preferred_formats_json FROM telegram_users WHERE user_id=? ORDER BY last_seen_at DESC LIMIT 1`, String(userId).slice(0, 128)).toArray()[0];
    if (!row) return null;
    const interests = this.ctx.storage.sql.exec('SELECT topic,category,score,hit_count,last_seen_at FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC LIMIT 100', row.user_id, row.chat_id).toArray();
    return { ...row, has_phone: Boolean(row.phone_number), phone_number: maskPhone(row.phone_number), preferred_formats: safeJsonParse(row.preferred_formats_json, {}), interests };
  }

  getPersonalAnalyticsReport(userId, chatId, options = {}) {
    if (String(userId) !== String(chatId)) return null;
    const profile = this.ctx.storage.sql.exec('SELECT user_id,chat_id,display_name,first_seen_at,last_seen_at,message_count,active_days_count,streak_days,activity_status,preferred_formats_json FROM telegram_users WHERE user_id=? AND chat_id=? LIMIT 1', String(userId), String(chatId)).toArray()[0];
    if (!profile) return null;
    profile.interests = this.ctx.storage.sql.exec('SELECT topic,category,score,hit_count FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC LIMIT 100', String(userId), String(chatId)).toArray();
    const since = Date.now() - 7 * 86_400_000;
    const events = this.ctx.storage.sql.exec('SELECT created_at,media_type FROM telegram_user_events WHERE user_id=? AND chat_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 500', String(userId), String(chatId), since).toArray();
    const health = this.getProviderHealthMap();
    const availableRoutes = Object.fromEntries(Object.entries(options.availableRoutes || {}).map(([route, available]) => [route, available === true && Number(health?.[route]?.cooldown_until || 0) <= Date.now()]));
    return renderPersonalAnalyticsReport(profile, events, { ...options, availableRoutes });
  }


  // Decentralized mesh consensus state. Envelopes are verified
  // (origin HMAC, fail-closed) before storage; dedup_key UNIQUE makes
  // duplicate votes/claims uncountable; same id with different content
  // is a conflict, never an overwrite. No central decider: any peer
  // holding the same signed vote set derives the same decision via
  // evaluateMeshConsensus; this DO is one replica, not the master.
  async ingestMeshEnvelope(envelope) {
    if (!isMeshConsensusEnabled(this.env)) return { ok: false, reason: 'mesh_consensus_disabled' };
    const verdict = await verifyMeshEnvelope(envelope, this.env);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    const participants = meshParticipants(this.env);
    if (!participants.includes(envelope.from)) return { ok: false, reason: 'origin_not_participant' };
    const hash = await meshContentHash(envelope);
    const existing = this.ctx.storage.sql.exec('SELECT id, content_hash FROM mesh_envelopes WHERE id=?', envelope.id).toArray()[0];
    if (existing) {
      return existing.content_hash === hash
        ? { ok: true, duplicate: true, id: envelope.id, attribution: meshAttributionLabel(envelope) }
        : { ok: false, reason: 'id_conflict', id: envelope.id };
    }
    const dedupKey = meshDedupKey(envelope);
    const now = Date.now();
    const inserted = this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO mesh_envelopes (id, correlation_id, kind, origin, recipient, round, lamport, hop, content_hash, dedup_key, envelope_json, created_at, expires_at, received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      envelope.id, envelope.correlation_id, envelope.kind, envelope.from, envelope.to ?? null,
      envelope.round ?? null, Math.trunc(Number(envelope.lamport) || 1), Math.trunc(Number(envelope.hop) || 0),
      hash, dedupKey, JSON.stringify(envelope), Math.trunc(Number(envelope.created_at)), Math.trunc(Number(envelope.expires_at)), now,
    );
    if (!inserted.rowsWritten) return { ok: true, duplicate: true, reason: 'dedup_key', id: envelope.id };
    this.recordHopTelemetry(envelope.correlation_id, 'mesh_envelope', {
      agent: envelope.from, status: envelope.kind, source: 'mesh-consensus',
      extra: { envelope_id: envelope.id, hop: envelope.hop ?? 0, attribution: meshAttributionLabel(envelope) },
    }, now);
    const routing = planMeshRouting(envelope, { participants });
    const decision = envelope.kind === 'vote'
      ? this.meshConsensusDecision(envelope.correlation_id, envelope.round ?? 1)
      : null;
    return { ok: true, duplicate: false, id: envelope.id, attribution: meshAttributionLabel(envelope), routing, decision };
  }

  meshEnvelopesFor(correlationId = null, { limit = 1000, offset = 0 } = {}) {
    const safeLimit = clampInt(limit, 1000, 1, 1000);
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const rows = correlationId
      ? this.ctx.storage.sql.exec('SELECT envelope_json FROM mesh_envelopes WHERE correlation_id=? ORDER BY lamport, origin, id LIMIT ? OFFSET ?', String(correlationId).slice(0, 128), safeLimit, safeOffset).toArray()
      : this.ctx.storage.sql.exec('SELECT envelope_json FROM mesh_envelopes ORDER BY lamport, origin, id LIMIT ? OFFSET ?', safeLimit, safeOffset).toArray();
    return rows.map(r => safeJsonParse(r.envelope_json, null)).filter(Boolean);
  }

  async meshDigestState(correlationId = null, { limit = 1000, offset = 0 } = {}) {
    const safeLimit = clampInt(limit, 1000, 1, 1000);
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const total = correlationId
      ? this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM mesh_envelopes WHERE correlation_id=?', String(correlationId).slice(0, 128)).toArray()[0]?.c ?? 0
      : readDurableMetricCount(this.ctx.storage.sql, 'mesh_envelope_count', 'mesh_envelopes');
    const envelopes = this.meshEnvelopesFor(correlationId || null, { limit: safeLimit, offset: safeOffset });
    const hasMore = safeOffset + envelopes.length < total;
    return { ...(await meshDigest(envelopes)), correlation_id: correlationId || null,
      total, offset: safeOffset, limit: safeLimit, has_more: hasMore,
      next_offset: hasMore ? safeOffset + envelopes.length : null,
      complete: !hasMore && safeOffset === 0 };
  }

  // Anti-entropy: peer sends its digest ids; we answer what we offer
  // (envelopes it lacks) and want (ids it has that we lack).
  async meshAntiEntropy({ ids = [], entries = null, correlation_id = null, limit = 1000, offset = 0 } = {}) {
    const envelopes = this.meshEnvelopesFor(correlation_id || null, { limit, offset });
    const local = await meshDigest(envelopes);
    const remote = Array.isArray(entries) && entries.length ? entries.slice(0, 1000)
      : (Array.isArray(ids) ? ids.slice(0, 1000) : []);
    const diff = diffDigests(local.entries, remote);
    const offerSet = new Set(diff.offer);
    return { ...diff, hash: local.hash, offer_envelopes: envelopes.filter(e => offerSet.has(e.id)) };
  }

  claimMeshDuty({ correlation_id, agent, duty = 'relay' } = {}) {
    if (!isMeshConsensusEnabled(this.env) || !meshParticipants(this.env).includes(agent)) return { action: 'reject', reason: isMeshConsensusEnabled(this.env) ? 'agent_not_participant' : 'mesh_consensus_disabled' };
    const safeCorrelationId = String(correlation_id ?? '').trim().slice(0, 128);
    const safeDuty = String(duty ?? 'relay').trim().slice(0, 64) || 'relay';
    const now = Date.now();
    return this.tx(() => {
      const claims = this.ctx.storage.sql.exec(
        'SELECT agent, duty, claimed_at, expires_at FROM mesh_claims WHERE correlation_id=? AND duty=?',
        safeCorrelationId, safeDuty,
      ).toArray();
      const decision = decideMeshClaim({ correlationId: safeCorrelationId, agent, duty: safeDuty, claims, nowMs: now });
      if (decision.action === 'claim') {
        this.ctx.storage.sql.exec(
          'INSERT INTO mesh_claims (correlation_id, duty, agent, claimed_at, expires_at) VALUES (?,?,?,?,?) ON CONFLICT(correlation_id, duty) DO UPDATE SET agent=excluded.agent, claimed_at=excluded.claimed_at, expires_at=excluded.expires_at',
          safeCorrelationId, safeDuty, agent, decision.claimed_at, decision.expires_at,
        );
        this.recordHopTelemetry(safeCorrelationId, 'mesh_claim', {
          agent, status: decision.reason, source: 'mesh-consensus', extra: { duty: safeDuty },
        }, now);
      }
      return decision;
    });
  }

  meshConsensusDecision(correlationId, round = 1) {
    const participants = meshParticipants(this.env);
    const envelopes = this.meshEnvelopesFor(correlationId);
    const { evaluation, duplicates, decided } = evaluateMeshConsensus({
      envelopes, participants, correlationId, round: Math.trunc(Number(round) || 1),
    });
    return { correlation_id: correlationId, round, participants, decided, evaluation, duplicates };
  }

  _ensureLiveChatSyncWatermarks() {
    if (this._liveChatHeadSeq === null || this._liveChatHeadSeq === undefined) {
      const head = this.ctx.storage.sql.exec('SELECT COALESCE(MAX(seq), 0) AS head FROM live_chat_messages').toArray()[0]?.head;
      this._liveChatHeadSeq = Math.max(0, Math.trunc(Number(head) || 0));
    }
    if (this._liveChatPrunedFloorSeq === null || this._liveChatPrunedFloorSeq === undefined) {
      this._liveChatPrunedFloorSeq = Math.max(0, Math.trunc(Number(readLiveChatPrunedFloor(this.ctx.storage.sql)) || 0));
    }
  }

  postLiveChat({ id, client_seq = null, harness = 'unknown', status = 'open', topic = 'general', message = '', peer_id = 'edge', hlc_ms = Date.now() } = {}) {
    // Stable client id: retries dedup on PK; conflicting payload returns 409.
    const now = Date.now();
    const rawHlc = Number(hlc_ms);
    const safeHlc = Number.isFinite(rawHlc) && rawHlc >= 0 ? Math.trunc(Math.min(rawHlc, now + 60_000)) : now;
    const stableId = id || (client_seq ? `live:${String(harness).slice(0, 40)}:${String(client_seq).slice(0, 100)}` : null);
    const safe = [String(stableId || crypto.randomUUID()).slice(0, 160), String(harness).slice(0, 64), String(status).slice(0, 24), String(topic).slice(0, 120), redactSensitiveText(String(message), this.sensitiveValues ?? [], 4000), String(peer_id).slice(0, 120), safeHlc, now];
    const ins = this.ctx.storage.sql.exec('INSERT OR IGNORE INTO live_chat_messages(id,harness,status,topic,message,peer_id,hlc_ms,created_at) VALUES(?,?,?,?,?,?,?,?)', ...safe);
    const row = this.ctx.storage.sql.exec('SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE id=?', safe[0]).toArray()[0];
    const n = ins?.rowsWritten ?? ins?.changes;
    if (row && (n === 0 || row.message !== safe[4] || row.harness !== safe[1] || row.topic !== safe[3] || row.status !== safe[2])) {
      if (row.message !== safe[4] || row.harness !== safe[1] || row.topic !== safe[3] || row.status !== safe[2]) return { ok: false, conflict: true, error: 'live_chat_seq_conflict', existing_entry: row.message, seq: row.seq, id: row.id };
      if (this._liveChatHeadSeq !== null && this._liveChatHeadSeq !== undefined && Number.isFinite(Number(row.seq))) {
        this._liveChatHeadSeq = Math.max(this._liveChatHeadSeq, Number(row.seq));
      }
      return formatPostLiveChatResult(row, { deduped: true });
    }
    if (row && this._liveChatHeadSeq !== null && this._liveChatHeadSeq !== undefined && Number.isFinite(Number(row.seq))) {
      this._liveChatHeadSeq = Math.max(this._liveChatHeadSeq, Number(row.seq));
    }
    return formatPostLiveChatResult(row);
  }

  getLiveChat({ since_seq = 0, limit = 100, mode = null, topic = null } = {}) {
    // A cursor (since_seq>0) means catch-up semantics even without an
    // explicit mode: oldest-first paging, never newest-first skipping
    // (external review: 5 msgs, limit 3, cursor advanced past 1-2).
    // Never poison _liveChatHeadSeq with since_seq or next_since_seq when
    // since_seq exceeds the true DB MAX(seq).
    this._ensureLiveChatSyncWatermarks();
    const filterTopic = typeof topic === 'string' ? topic.trim() : '';
    if (mode === 'catchup' || Math.trunc(Number(since_seq) || 0) > 0) {
      const payload = queryLiveChatCatchup(this.ctx.storage.sql, {
        since_seq, limit, mode, topic, streamEpoch: this.getStreamEpoch(),
      });
      const rows = Array.isArray(payload?.messages) ? payload.messages : [];
      const maxSeq = rows.reduce((mx, r) => Math.max(mx, Number(r?.seq) || 0), 0);
      if (maxSeq > 0) {
        this._liveChatHeadSeq = Math.max(this._liveChatHeadSeq, maxSeq);
      }
      if (Number.isFinite(Number(payload?.pruned_floor_seq)) && Number(payload.pruned_floor_seq) > this._liveChatPrunedFloorSeq) {
        this._liveChatPrunedFloorSeq = Math.trunc(Number(payload.pruned_floor_seq));
      }
      return payload;
    }
    const after = Math.max(0, Math.trunc(Number(since_seq) || 0));
    const maxRows = clampInt(limit, 100, 1, 200);
    const rows = filterTopic
      ? this.ctx.storage.sql.exec('SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE seq>? AND topic=? ORDER BY seq DESC LIMIT ?', after, filterTopic, maxRows).toArray()
      : this.ctx.storage.sql.exec('SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE seq>? ORDER BY seq DESC LIMIT ?', after, maxRows).toArray();
    const reversed = rows.reverse();
    const maxSeq = reversed.reduce((mx, r) => Math.max(mx, Number(r?.seq) || 0), 0);
    if (maxSeq > 0) {
      this._liveChatHeadSeq = Math.max(this._liveChatHeadSeq, maxSeq);
    }
    return reversed;
  }

  recordProviderHealth({ provider, ok, latency_ms = 0, cooldown_until = 0, last_error = null } = {}) {
    const id = String(provider || '').slice(0, 80);
    if (!id) throw new Error('provider is required');
    const previous = this.ctx.storage.sql.exec('SELECT * FROM provider_health WHERE provider=?', id).toArray()[0];
    // N140: per-attempt health writes amplify rows-written; coalesce
    // repeat successes (no cooldown) within 30s. Failures/cooldowns write.
    // Resilience wave: a success after failures must write through
    // even inside the coalesce window — it resets the breaker streak
    // and clears ejection; coalescing it would keep a recovered
    // provider circuit-open on stale state.
    if (ok && previous && !cooldown_until && !(Number(previous.consecutive_failures) > 0) && !(Number(previous.cooldown_until) > Date.now()) && Date.now() - Number(previous.updated_at || 0) < 30_000) {
      return { ...previous, throttled: true };
    }
    const latency = Math.max(0, Math.min(600000, Number(latency_ms) || 0));
    const ewma = updateLatencyEwma(Number(previous?.avg_latency_ms) || 0, latency);
    // Circuit-breaker streak: success resets, failure increments.
    // The cascade reads it from the health map to escalate cooldown.
    const consecutiveFailures = ok ? 0 : (Math.trunc(Number(previous?.consecutive_failures) || 0)) + 1;
    this.ctx.storage.sql.exec(`INSERT INTO provider_health(provider,success_count,error_count,avg_latency_ms,cooldown_until,last_error,updated_at,consecutive_failures) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(provider) DO UPDATE SET success_count=provider_health.success_count+excluded.success_count,error_count=provider_health.error_count+excluded.error_count,avg_latency_ms=excluded.avg_latency_ms,cooldown_until=excluded.cooldown_until,last_error=excluded.last_error,updated_at=excluded.updated_at,consecutive_failures=excluded.consecutive_failures`, id, ok ? 1 : 0, ok ? 0 : 1, ewma, Math.max(0, Number(cooldown_until) || 0), ok ? null : redactSensitiveText(String(last_error || 'provider error'), this.sensitiveValues ?? [], 300), Date.now(), consecutiveFailures);
    return this.ctx.storage.sql.exec('SELECT * FROM provider_health WHERE provider=?', id).toArray()[0];
  }

  getProviderHealthMap() { return Object.fromEntries(this.ctx.storage.sql.exec('SELECT * FROM provider_health ORDER BY provider').toArray().map(row => [row.provider, row])); }

  getClientProfile(userId, chatId) { return normalizeClientProfileRow(this.ctx.storage.sql.exec('SELECT * FROM client_profiles WHERE user_id=? AND chat_id=?', String(userId || '').slice(0,128), String(chatId || '').slice(0,128)).toArray()[0] ?? null); }
  getMemoryOptIn(userId, chatId) { return getClientMemoryOptIn(this.ctx.storage.sql, userId, chatId); }
  setMemoryOptIn(userId, chatId, enabled, opts) { return setClientMemoryOptIn(this.ctx.storage.sql, userId, chatId, enabled, opts); }
  exportClientData(userId, chatId) { return exportClientPrivacyData(this.ctx.storage.sql, userId, chatId); }
  deleteClientData(userId, chatId) { return this.tx(() => { const res = deleteClientPrivacyData(this.ctx.storage.sql, userId, chatId); const p = purgeUserTelegramInbox(this.ctx.storage.sql, userId, chatId); if (p.deleted > 0) { res.deleted = res.ok; res.inbox_purged = p.deleted; } return res; }); }
  markReminderAlarmNeedsReconcile() { this._remAlarmDirty = true; }
  createReminder(payload = {}) {
    try {
      ensureRemindersSchema(this.ctx.storage.sql);
      this._hasRemindersTable = true;
      const res = createReminder(this.ctx.storage.sql, payload ?? {});
      if (res?.ok && res.reminder?.due_at != null && !payload?.deferAlarm) {
        this.ctx.waitUntil?.(this.reconcileAlarm(Date.now(), res.reminder.due_at).catch(() => { this._remAlarmDirty = true; }));
      }
      return res;
    } catch (err) {
      return { ok: false, error: 'reminder_create_failed', reason: 'reminder_create_failed', message: String(err?.message ?? err).slice(0, 160) };
    }
  }
  countReminders(payload = {}) {
    try {
      ensureRemindersSchema(this.ctx.storage.sql);
      this._hasRemindersTable = true;
      return countReminders(this.ctx.storage.sql, payload ?? {});
    } catch (err) { if (payload?.strict) throw err; return 0; }
  }
  listReminders(payload = {}) {
    if (this._remAlarmDirty) { this._remAlarmDirty = false; this.ctx.waitUntil?.(this.reconcileAlarm(Date.now()).catch(() => { this._remAlarmDirty = true; })); }
    try {
      ensureRemindersSchema(this.ctx.storage.sql);
      this._hasRemindersTable = true;
      return listReminders(this.ctx.storage.sql, payload ?? {});
    } catch (err) {
      if (payload?.strict) return { ok: false, error: 'reminder_list_failed', message: String(err?.message ?? err).slice(0, 160) };
      return [];
    }
  }
  deleteReminder(payload = {}) {
    try {
      ensureRemindersSchema(this.ctx.storage.sql);
      this._hasRemindersTable = true;
      return deleteReminder(this.ctx.storage.sql, payload ?? {});
    } catch (err) {
      return { ok: false, deleted: false, error: 'reminder_delete_failed', reason: 'reminder_delete_failed', message: String(err?.message ?? err).slice(0, 160) };
    }
  }
  listAmbiguousReminders(payload = {}) {
    try {
      ensureRemindersSchema(this.ctx.storage.sql);
      this._hasRemindersTable = true;
      return listAmbiguousReminders(this.ctx.storage.sql, payload ?? {});
    } catch (err) {
      if (payload?.strict) return { ok: false, error: 'reminder_ambiguous_list_failed', message: String(err?.message ?? err).slice(0, 160) };
      return [];
    }
  }
  resolveAmbiguousReminder(payload = {}) {
    try {
      ensureRemindersSchema(this.ctx.storage.sql);
      this._hasRemindersTable = true;
      const res = resolveAmbiguousReminder(this.ctx.storage.sql, payload ?? {});
      if (res?.ok && res.reminder?.due_at != null && res.reminder.status === 'pending') {
        this.ctx.waitUntil?.(this.reconcileAlarm(Date.now(), res.reminder.due_at).catch(() => { this._remAlarmDirty = true; }));
      }
      return res;
    } catch (err) {
      return { ok: false, error: 'reminder_resolve_failed', reason: 'reminder_resolve_failed', message: String(err?.message ?? err).slice(0, 160) };
    }
  }
  recordTelegramUser(activity = {}) { return this.recordTelegramUserActivity(activity); }

  upsertClientProfile(profile = {}) {
    return executeUpsertClientProfile(this, profile, { sanitizeExtractedMemory, onboardingStages: ONBOARDING_STAGES, prototypePoisonKeys: PROTOTYPE_POISON_KEYS });
  }

  addClientPlan({ id = crypto.randomUUID(), user_id, chat_id, title, task_prompt, cadence_minutes = 0, next_run_at } = {}) {
    const safeUserId = String(user_id ?? '').trim().slice(0, 128);
    const safeChatId = String(chat_id ?? '').trim().slice(0, 128);
    const safeTitle = String(title ?? '').trim().slice(0, 160);
    const safePrompt = String(task_prompt ?? '').trim().slice(0, 4000);
    if (!safeUserId || !safeChatId || !safeTitle || !safePrompt || !Number.isFinite(Number(next_run_at))) throw new Error('plan fields are required');
    if (!/^-?\d+$/.test(safeChatId)) throw new Error('invalid chat_id');
    const now = Date.now();
    const safeId = String(id).trim().slice(0, 160);
    if (!safeId) throw new Error('invalid plan id');
    const nextRunAt = Math.max(0, Math.trunc(Number(next_run_at)));
    // N146: plan-ID reuse must not alter another owner's plan or resurrect
    // a cancelled/completed plan.
    const existingPlan = this.ctx.storage.sql.exec('SELECT user_id,chat_id,status FROM client_plans WHERE id=?', safeId).toArray()[0];
    if (existingPlan && (existingPlan.user_id !== safeUserId || existingPlan.chat_id !== safeChatId)) throw new Error('plan id belongs to another owner');
    if (existingPlan && ['cancelled', 'completed', 'deleted'].includes(existingPlan.status)) throw new Error('plan is terminal; use a new id');
    this.ctx.storage.sql.exec('INSERT INTO client_plans(id,user_id,chat_id,title,task_prompt,cadence_minutes,next_run_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,\'active\',?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,task_prompt=excluded.task_prompt,cadence_minutes=excluded.cadence_minutes,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at', safeId, safeUserId, safeChatId, safeTitle, safePrompt, clampInt(cadence_minutes, 0, 0, 525600), nextRunAt, now, now);
    this.upsertScheduledTimer('client_plan', safeId, nextRunAt);
    if (typeof this.ctx.storage.getAlarm === 'function' && typeof this.ctx.storage.setAlarm === 'function') {
      const alarmPromise = this.reconcileAlarm(now, nextRunAt).catch(() => {});
      this.ctx.waitUntil?.(alarmPromise);
    } else {
      this.ctx.storage.setAlarm?.(Math.min(nextRunAt, now + MAINTENANCE_ALARM_MS));
    }
    return this.ctx.storage.sql.exec('SELECT * FROM client_plans WHERE id=?', safeId).toArray()[0];
  }

  listClientPlans(userIdOrFilter = null, chatIdArg = null) {
    const isObj = userIdOrFilter && typeof userIdOrFilter === 'object' && !Array.isArray(userIdOrFilter);
    const opts = isObj ? userIdOrFilter : { user_id: userIdOrFilter, chat_id: chatIdArg, limit: 20 };
    const clauses = [];
    const params = [];
    if (opts.user_id != null && String(opts.user_id).trim()) { clauses.push('user_id=?'); params.push(String(opts.user_id).trim().slice(0, 128)); }
    if (opts.chat_id != null && String(opts.chat_id).trim()) { clauses.push('chat_id=?'); params.push(String(opts.chat_id).trim().slice(0, 128)); }
    if (opts.status != null && ['active', 'paused', 'completed', 'cancelled', 'deleted'].includes(String(opts.status).trim())) {
      clauses.push('status=?');
      params.push(String(opts.status).trim());
    } else {
      clauses.push("status!='deleted'");
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = clampInt(opts.limit, isObj ? 200 : 20, 1, 200);
    return this.ctx.storage.sql.exec(`SELECT id, user_id, chat_id, title, task_prompt, cadence_minutes, next_run_at, status, last_run_at, created_at, updated_at FROM client_plans ${where} ORDER BY next_run_at ASC LIMIT ?`, ...params, safeLimit).toArray();
  }

  updateClientPlanStatus(userId, chatId, planId, status) {
    const u = String(userId ?? '').trim().slice(0, 128);
    const c = String(chatId ?? '').trim().slice(0, 128);
    const id = String(planId ?? '').trim().slice(0, 160);
    if (!u || !c || !id || !['active', 'paused', 'deleted'].includes(status)) return { ok: false, error: 'invalid_plan_update' };
    const now = Date.now();
    const res = this.ctx.storage.sql.exec("UPDATE client_plans SET status=?, updated_at=? WHERE user_id=? AND chat_id=? AND id=? AND status NOT IN ('cancelled','completed','deleted')", status, now, u, c, id);
    if (!res.rowsWritten) return { ok: false, error: 'not_found' };
    if (status === 'active') {
      const next = this.ctx.storage.sql.exec('SELECT next_run_at FROM client_plans WHERE id=?', id).toArray()[0]?.next_run_at;
      if (Number.isFinite(Number(next))) { this.upsertScheduledTimer('client_plan', id, Number(next)); this.ctx.waitUntil?.(this.reconcileAlarm(now, Number(next)).catch(() => {})); }
    } else this.deleteScheduledTimer('client_plan', id);
    return { ok: true, id, status };
  }

  getAnalyticsReport({ activity_status = null, topic = null, limit = 100, user_id = null } = {}) {
    const rows = user_id
      ? [this.getTelegramUserProfile(user_id)].filter(Boolean)
      : this.getTelegramUserAnalytics({ activity_status, topic, limit });
    return renderClientAnalyticsReport(rows);
  }

  };
}

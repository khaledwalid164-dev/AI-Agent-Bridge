import { DurableObject } from 'cloudflare:workers';
import migrations from '../migrations/0001-operational-state.sql';
import slackInbox from '../migrations/0002-slack-inbox.sql';
import { handleIngress } from './ingress.mjs';
import { canonicalJsonStringify, redactSensitiveText } from './security.mjs';

const DEFAULT_JOB_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_EMAIL_LEASE_MS = 2 * 60 * 1000;
const DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const MAINTENANCE_ALARM_MS = 6 * 60 * 60 * 1000;
const MAX_AUDIT_ROWS = 1000;

function safeJsonParse(raw, fallback = null) {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export class BridgeState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sensitiveValues = Object.entries(env)
      .filter(([name, value]) => /SECRET|TOKEN|API_KEY|DISPATCH_KEY/i.test(name) && typeof value === 'string')
      .map(([, value]) => value);
    if (typeof this.ctx.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair !== 'undefined') {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
    this.ctx.storage.sql.exec(migrations);
    this.ctx.storage.sql.exec(slackInbox);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (idempotency_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, decision_json TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER, last_error TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_providers (provider TEXT PRIMARY KEY, daily_cap INTEGER NOT NULL, max_inflight INTEGER NOT NULL, inflight INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO email_providers(provider,daily_cap,max_inflight) VALUES ('gmail',350,10),('outlook',150,3);
      CREATE TABLE IF NOT EXISTS email_send_log (id TEXT PRIMARY KEY, provider TEXT NOT NULL, sent_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_leases (lease_id TEXT PRIMARY KEY, provider TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hitl_approvals (approval_id TEXT PRIMARY KEY, job_key TEXT NOT NULL, action TEXT NOT NULL, channel TEXT NOT NULL, message_ts TEXT, status TEXT NOT NULL DEFAULT 'PENDING', decided_by TEXT, created_at INTEGER NOT NULL, decided_at INTEGER);
    `);
    const columns = this.ctx.storage.sql.exec('PRAGMA table_info(jobs)').toArray();
    const hasColumn = name => columns.some(column => column.name === name);
    if (!hasColumn('result_json')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN result_json TEXT');
    if (!hasColumn('provider')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN provider TEXT');
    if (!hasColumn('lease_until')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN lease_until INTEGER');
    if (!hasColumn('lease_token')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN lease_token INTEGER NOT NULL DEFAULT 0');
    if (!hasColumn('target_agent')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN target_agent TEXT');
    if (!hasColumn('reply_target')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN reply_target TEXT');
    if (!hasColumn('correlation_id')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN correlation_id TEXT');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_claim ON jobs (status, next_run_at, updated_at, idempotency_key)');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS email_leases_exp ON email_leases (expires_at, provider)');
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ws/daemon' && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['daemon']);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('Not found', { status: 404 });
  }

  webSocketMessage(ws, message) {
    if (message === 'ping') {
      try { ws.send('pong'); } catch {}
    }
  }

  webSocketClose() {}

  broadcastJobAvailable(idempotencyKey, targetAgent = null) {
    if (typeof this.ctx.getWebSockets !== 'function') return 0;
    const message = JSON.stringify({ type: 'job_available', idempotency_key: idempotencyKey, target_agent: targetAgent, ts: Date.now() });
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets('daemon')) {
      try {
        ws.send(message);
        delivered += 1;
      } catch {}
    }
    return delivered;
  }

  recordHopTelemetry(jobId, event, { agent = 'auto', status = 'ok', latencyMs = null, source = 'bridge' } = {}, now = Date.now()) {
    const detail = JSON.stringify({ job_id: String(jobId), event, agent, status, latency_ms: latencyMs, created_at: now });
    this.ctx.storage.sql.exec(
      'INSERT INTO audit_events (task_id, event_type, source, detail, recorded_at) VALUES (NULL, ?, ?, ?, ?)',
      event, source, detail, now,
    );
  }

  async scheduleMaintenance(now = Date.now()) {
    if (typeof this.ctx.storage.getAlarm !== 'function' || typeof this.ctx.storage.setAlarm !== 'function') return;
    const current = await this.ctx.storage.getAlarm();
    if (!current) await this.ctx.storage.setAlarm(now + MAINTENANCE_ALARM_MS);
  }

  controlMode() {
    return this.ctx.storage.sql.exec('SELECT mode FROM bridge_control WHERE id=1').toArray()[0]?.mode ?? 'RUNNING';
  }

  setControlMode(mode) {
    if (!['PAUSED', 'RUNNING', 'STOPPED'].includes(mode)) throw new Error('Invalid control mode');
    this.ctx.storage.sql.exec('INSERT INTO bridge_control (id, mode) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode', mode);
    return { mode };
  }

  recordSlackEvent(event) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO slack_inbox (event_id, event_json, received_at) VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING',
      event.eventId, JSON.stringify(event), Date.now(),
    );
    this.ctx.waitUntil?.(this.scheduleMaintenance().catch(() => {}));
    return result.rowsWritten > 0;
  }

  claimEvent(eventId, source) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO inbound_events (transport, event_id, received_at) VALUES (?, ?, ?) ON CONFLICT (transport, event_id) DO NOTHING',
      source, eventId, Date.now(),
    );
    this.ctx.waitUntil?.(this.scheduleMaintenance().catch(() => {}));
    return result.rowsWritten > 0;
  }

  enqueue(key, payload, decision) {
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO jobs (idempotency_key,payload_json,decision_json,status,updated_at) VALUES (?,?,?,\'queued\',?)', key, canonicalJsonStringify(payload), canonicalJsonStringify(decision), Date.now());
    return this.ctx.storage.sql.exec('SELECT status FROM jobs WHERE idempotency_key=?', key).toArray()[0];
  }

  dispatchEvent(eventId, source, payload, decision) {
    const key = String(eventId);
    const timestamp = Date.now();
    if (this.controlMode() === 'STOPPED') {
      return { blocked: true, status: 'stopped', idempotency_key: key };
    }
    const targetAgent = decision?.target_agent ?? payload?.target_agent ?? null;
    const replyTarget = decision?.reply_target ?? payload?.reply_target ?? null;
    const correlationId = decision?.correlation_id ?? payload?.correlation_id ?? null;
    const outcome = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        'INSERT INTO inbound_events (transport,event_id,received_at) VALUES (?,?,?) ON CONFLICT (transport, event_id) DO NOTHING',
        source, key, timestamp,
      );
      const payloadJson = canonicalJsonStringify(payload);
      const decisionJson = canonicalJsonStringify(decision);
      const existing = this.ctx.storage.sql.exec('SELECT payload_json,decision_json,status FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (existing) {
        const existingPayloadCanonical = canonicalJsonStringify(safeJsonParse(existing.payload_json, existing.payload_json));
        const existingDecisionCanonical = canonicalJsonStringify(safeJsonParse(existing.decision_json, existing.decision_json));
        if (existingPayloadCanonical !== payloadJson || existingDecisionCanonical !== decisionJson) {
          return { conflict: true, idempotency_key: key, status: existing.status };
        }
        return { deduplicated: true, idempotency_key: key, status: existing.status };
      }
      this.ctx.storage.sql.exec(
        "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,target_agent,reply_target,correlation_id,updated_at) VALUES (?,?,?,'queued',?,?,?,?)",
        key, payloadJson, decisionJson, targetAgent, replyTarget, correlationId, timestamp,
      );
      this.recordHopTelemetry(key, 'enqueued', { agent: targetAgent ?? 'auto', status: 'queued', source }, timestamp);
      return { deduplicated: false, idempotency_key: key, status: 'queued' };
    });
    if (!outcome.deduplicated && !outcome.conflict && !outcome.blocked) {
      this.broadcastJobAvailable(key, targetAgent);
      this.ctx.waitUntil?.(this.scheduleMaintenance(timestamp).catch(() => {}));
    }
    return outcome;
  }

  jobStatus(key) {
    const row = this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,lease_token,next_run_at,lease_until,last_error,result_json,provider,target_agent,reply_target,correlation_id,updated_at FROM jobs WHERE idempotency_key=?', key).toArray()[0];
    if (!row) return null;
    return {
      idempotency_key: row.idempotency_key,
      status: row.status,
      attempts: row.attempts,
      lease_token: row.lease_token ?? 0,
      next_run_at: row.next_run_at,
      lease_until: row.lease_until ?? null,
      error: row.last_error,
      output: safeJsonParse(row.result_json, null),
      provider: row.provider ?? null,
      target_agent: row.target_agent ?? null,
      reply_target: row.reply_target ?? null,
      correlation_id: row.correlation_id ?? null,
      updated_at: row.updated_at,
    };
  }

  listJobs({ status = null, limit = 20 } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const rows = status
      ? this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,lease_token,provider,target_agent,reply_target,last_error,updated_at FROM jobs WHERE status=? ORDER BY updated_at DESC LIMIT ?', status, safeLimit).toArray()
      : this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,lease_token,provider,target_agent,reply_target,last_error,updated_at FROM jobs ORDER BY updated_at DESC LIMIT ?', safeLimit).toArray();
    return rows.map(row => ({
      idempotency_key: row.idempotency_key,
      status: row.status,
      attempts: row.attempts,
      lease_token: row.lease_token ?? 0,
      provider: row.provider ?? null,
      target_agent: row.target_agent ?? null,
      reply_target: row.reply_target ?? null,
      error: row.last_error ?? null,
      updated_at: row.updated_at,
    }));
  }

  purgeJobs({ statuses = ['dead_letter', 'retry_wait', 'running', 'queued'], prefixes = [] } = {}) {
    const allowedStatuses = new Set(['queued', 'running', 'retry_wait', 'succeeded', 'dead_letter']);
    const validStatuses = (Array.isArray(statuses) ? statuses : []).filter(s => allowedStatuses.has(s));
    const safePrefixes = (Array.isArray(prefixes) ? prefixes : []).filter(p => typeof p === 'string' && p.length > 0);
    return this.ctx.storage.transactionSync(() => {
      const all = this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,provider,target_agent,reply_target,last_error,result_json,updated_at FROM jobs ORDER BY updated_at ASC').toArray();
      const matched = all.filter(row => {
        const statusOk = validStatuses.length === 0 || validStatuses.includes(row.status);
        const prefixOk = safePrefixes.length === 0 || safePrefixes.some(p => row.idempotency_key.startsWith(p));
        return statusOk && prefixOk;
      });
      for (const row of matched) {
        this.ctx.storage.sql.exec('DELETE FROM jobs WHERE idempotency_key=?', row.idempotency_key);
      }
      return { purged: matched.length, archived: matched };
    });
  }

  claimNextJob(options = {}) {
    const now = Date.now();
    if (this.controlMode() !== 'RUNNING') return null;
    const leaseMs = Math.max(30_000, Number(options.leaseMs) || DEFAULT_JOB_LEASE_MS);
    const targetAgent = typeof options.targetAgent === 'string' && options.targetAgent && options.targetAgent !== 'auto' ? options.targetAgent : null;
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE jobs SET status=CASE WHEN attempts>=3 THEN 'dead_letter' ELSE 'retry_wait' END, next_run_at=CASE WHEN attempts>=3 THEN NULL ELSE ? END, lease_until=NULL, last_error=COALESCE(last_error, 'Worker lease expired before completion'), updated_at=? WHERE status='running' AND lease_until IS NOT NULL AND lease_until<=?",
        now, now, now,
      );
      const selectSql = targetAgent
        ? "SELECT idempotency_key FROM jobs WHERE (status='queued' OR (status='retry_wait' AND next_run_at<=?)) AND attempts<3 AND (target_agent IS NULL OR target_agent='auto' OR target_agent=?) ORDER BY updated_at,idempotency_key LIMIT 1"
        : "SELECT idempotency_key FROM jobs WHERE (status='queued' OR (status='retry_wait' AND next_run_at<=?)) AND attempts<3 ORDER BY updated_at,idempotency_key LIMIT 1";
      const rows = targetAgent
        ? this.ctx.storage.sql.exec(`UPDATE jobs SET status='running',attempts=attempts+1,lease_token=COALESCE(lease_token,0)+1,next_run_at=NULL,lease_until=?,updated_at=? WHERE idempotency_key=(${selectSql}) RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_until,target_agent,reply_target`, now + leaseMs, now, now, targetAgent).toArray()
        : this.ctx.storage.sql.exec(`UPDATE jobs SET status='running',attempts=attempts+1,lease_token=COALESCE(lease_token,0)+1,next_run_at=NULL,lease_until=?,updated_at=? WHERE idempotency_key=(${selectSql}) RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_until,target_agent,reply_target`, now + leaseMs, now, now).toArray();
      const row = rows[0];
      if (!row) return null;
      this.recordHopTelemetry(row.idempotency_key, 'claimed', { agent: row.target_agent ?? targetAgent ?? 'auto', status: 'running', source: 'daemon' }, now);
      return {
        idempotency_key: row.idempotency_key,
        payload: safeJsonParse(row.payload_json, {}),
        decision: safeJsonParse(row.decision_json, {}),
        status: row.status,
        attempts: row.attempts,
        lease_token: row.lease_token,
        lease_until: row.lease_until,
        target_agent: row.target_agent ?? null,
        reply_target: row.reply_target ?? null,
      };
    });
  }

  completeJob(key, { ok, blocked = false, output = '', error = '', provider = null, lease_token = null, latency_ms = null }) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec('SELECT attempts,status,lease_token,payload_json,reply_target,target_agent FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (!row || row.status !== 'running') return { updated: false };
      if (lease_token !== null && lease_token !== undefined && Number(lease_token) !== Number(row.lease_token)) {
        return { updated: false, stale_lease: true, expected_lease_token: row.lease_token };
      }
      const storedPayload = safeJsonParse(row.payload_json, {});
      const storedTask = typeof storedPayload?.task === 'string' ? storedPayload.task : (typeof storedPayload?.text === 'string' ? storedPayload.text : null);
      const approvedFalse = (() => { try { const parsed = JSON.parse(String(output)); return parsed?.approved === false || parsed?.ok === false; } catch { return false; } })();
      if (ok && (!String(output).trim() || error || !provider || approvedFalse)) return { updated: false, invalid_success: true };
      if (ok) {
        this.ctx.storage.sql.exec('UPDATE jobs SET status=\'succeeded\',result_json=?,provider=?,last_error=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?', JSON.stringify(output), provider, now, key);
        this.recordHopTelemetry(key, 'succeeded', { agent: provider ?? row.target_agent ?? 'auto', status: 'succeeded', latencyMs: latency_ms, source: 'daemon' }, now);
        return { updated: true, status: 'succeeded', attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null };
      }
      const dead = row.attempts >= 3;
      const status = blocked ? 'blocked' : dead ? 'dead_letter' : 'retry_wait';
      this.ctx.storage.sql.exec('UPDATE jobs SET status=?,provider=?,last_error=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?', status, provider, redactSensitiveText(error, this.sensitiveValues), status === 'retry_wait' ? now + row.attempts * 60000 : null, now, key);
      this.recordHopTelemetry(key, status, { agent: provider ?? row.target_agent ?? 'auto', status, latencyMs: latency_ms, source: 'daemon' }, now);
      return { updated: true, status, attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null };
    });
  }

  createApproval({ approvalId, jobKey, action, channel, messageTs }) {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO hitl_approvals (approval_id, job_key, action, channel, message_ts, status, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?)",
      approvalId, jobKey, action, channel, messageTs, now,
    );
    return { approval_id: approvalId, job_key: jobKey, channel, message_ts: messageTs, status: 'PENDING' };
  }

  resolveApproval(approvalId, { status, decidedBy }) {
    const now = Date.now();
    const row = this.ctx.storage.sql.exec('SELECT approval_id, job_key, action, channel, message_ts, status FROM hitl_approvals WHERE approval_id=?', approvalId).toArray()[0];
    if (!row) return null;
    this.ctx.storage.sql.exec('UPDATE hitl_approvals SET status=?, decided_by=?, decided_at=? WHERE approval_id=?', status, decidedBy, now, approvalId);
    this.recordHopTelemetry(row.job_key, `hitl_${status.toLowerCase()}`, { agent: decidedBy ?? 'human', status, source: 'slack-hitl' }, now);
    return { ...row, status, decided_by: decidedBy, decided_at: now };
  }

  status() {
    const counts = this.ctx.storage.sql.exec('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status').toArray();
    const email = this.ctx.storage.sql.exec(`SELECT p.provider,p.daily_cap,p.max_inflight,p.inflight,p.cooldown_until,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider`, Date.now() - 86400000).toArray();
    const wsConnected = typeof this.ctx.getWebSockets === 'function' ? this.ctx.getWebSockets('daemon').length : 0;
    return {
      control_mode: this.controlMode(),
      daemons_connected: wsConnected,
      jobs: Object.fromEntries(counts.map(row => [row.status, row.count])),
      dead_letter: counts.find(row => row.status === 'dead_letter')?.count ?? 0,
      email,
      circuit_breakers: email.map(({ provider, cooldown_until }) => ({ provider, open: cooldown_until > Date.now(), cooldown_until })),
    };
  }

  syncEmailInflight(now = Date.now()) {
    this.ctx.storage.sql.exec('DELETE FROM email_leases WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec('UPDATE email_providers SET inflight = COALESCE((SELECT COUNT(*) FROM email_leases WHERE email_leases.provider = email_providers.provider), 0)');
  }

  routeEmail(now = Date.now(), ttlMs = DEFAULT_EMAIL_LEASE_MS) {
    const safeTtl = Math.min(15 * 60 * 1000, Math.max(2 * 60 * 1000, Number(ttlMs) || DEFAULT_EMAIL_LEASE_MS));
    return this.ctx.storage.transactionSync(() => {
      this.syncEmailInflight(now);
      const rows = this.ctx.storage.sql.exec(`SELECT p.*,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider ORDER BY (CAST(COUNT(l.id) AS REAL)/p.daily_cap) ASC`, now - 86400000).toArray();
      const row = rows.find(p => p.inflight < p.max_inflight && p.cooldown_until <= now && p.used_24h < p.daily_cap);
      if (!row) return null;
      const leaseId = crypto.randomUUID();
      const expiresAt = now + safeTtl;
      this.ctx.storage.sql.exec('INSERT INTO email_leases (lease_id, provider, created_at, expires_at) VALUES (?, ?, ?, ?)', leaseId, row.provider, now, expiresAt);
      this.ctx.storage.sql.exec('UPDATE email_providers SET inflight=inflight+1 WHERE provider=?', row.provider);
      return { provider: row.provider, lease_id: leaseId, max_inflight: row.max_inflight, expires_at: expiresAt };
    });
  }

  releaseEmail(leaseId, { ok = true, messageId = null, rateLimited = false } = {}, now = Date.now()) {
    return this.ctx.storage.transactionSync(() => {
      const lease = this.ctx.storage.sql.exec('SELECT lease_id, provider FROM email_leases WHERE lease_id=?', leaseId).toArray()[0];
      if (!lease) return { released: false };
      this.ctx.storage.sql.exec('DELETE FROM email_leases WHERE lease_id=?', leaseId);
      this.syncEmailInflight(now);
      if (ok && typeof messageId === 'string' && messageId.trim()) {
        this.ctx.storage.sql.exec('INSERT OR IGNORE INTO email_send_log (id, provider, sent_at) VALUES (?, ?, ?)', messageId || leaseId, lease.provider, now);
      }
      if (rateLimited) {
        this.ctx.storage.sql.exec('UPDATE email_providers SET cooldown_until=? WHERE provider=?', now + 16 * 60 * 1000, lease.provider);
      }
      return { released: true, provider: lease.provider, recorded: Boolean(ok && typeof messageId === 'string' && messageId.trim()), rate_limited: Boolean(rateLimited) };
    });
  }

  failJob(key, error) {
    const row = this.ctx.storage.sql.exec('SELECT attempts FROM jobs WHERE idempotency_key=?', key).toArray()[0];
    if (!row) return null;
    const attempts = row.attempts + 1;
    const status = attempts >= 3 ? 'dead_letter' : 'retry_wait';
    this.ctx.storage.sql.exec('UPDATE jobs SET attempts=?,status=?,last_error=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?', attempts, status, redactSensitiveText(error, this.sensitiveValues), status === 'retry_wait' ? Date.now() + attempts * 60000 : null, Date.now(), key);
    return { attempts, status };
  }

  pruneExpired(now = Date.now(), retentionMs = DEFAULT_RETENTION_MS) {
    const cutoff = now - retentionMs;
    return this.ctx.storage.transactionSync(() => {
      this.syncEmailInflight(now);
      const inbound = this.ctx.storage.sql.exec('DELETE FROM inbound_events WHERE received_at < ?', cutoff).rowsWritten;
      const slack = this.ctx.storage.sql.exec('DELETE FROM slack_inbox WHERE received_at < ?', cutoff).rowsWritten;
      const emailLogs = this.ctx.storage.sql.exec('DELETE FROM email_send_log WHERE sent_at < ?', cutoff).rowsWritten;
      const jobs = this.ctx.storage.sql.exec("DELETE FROM jobs WHERE status IN ('succeeded', 'dead_letter') AND updated_at < ?", cutoff).rowsWritten;
      const audits = this.ctx.storage.sql.exec('DELETE FROM audit_events WHERE seq NOT IN (SELECT seq FROM audit_events ORDER BY seq DESC LIMIT ?)', MAX_AUDIT_ROWS).rowsWritten;
      return { inbound, slack, emailLogs, jobs, audits };
    });
  }

  async alarm() {
    const now = Date.now();
    this.pruneExpired(now);
    await this.scheduleMaintenance(now);
  }
}

export default { fetch: handleIngress };

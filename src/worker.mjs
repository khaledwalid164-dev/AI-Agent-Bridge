import { DurableObject } from 'cloudflare:workers';
import migrations from '../migrations/0001-operational-state.sql';
import slackInbox from '../migrations/0002-slack-inbox.sql';
import { handleIngress } from './ingress.mjs';
import { canonicalJsonStringify } from './security.mjs';
import { sanitizeDiagnosticError, CLOUD_ONLY_TARGET_AGENTS, HELPER_FAILURE_RE, isTerminalFailure } from './cloud-executor.mjs';

const DEFAULT_JOB_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_EMAIL_LEASE_MS = 2 * 60 * 1000;
const DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const MAINTENANCE_ALARM_MS = 6 * 60 * 60 * 1000;
const MAX_AUDIT_ROWS = 1000;
const WS_STALE_MS = 120_000;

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
    this.env = env ?? {};
    this.sensitiveValues = Object.entries(this.env)
      .filter(([name, value]) => /SECRET|TOKEN|API_KEY|DISPATCH_KEY|PIN|PRIVATE_JWK/i.test(name) && typeof value === 'string')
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
      CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT, redirect_uris_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS oauth_codes (code TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL DEFAULT 'S256', scope TEXT NOT NULL, audience TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS oauth_tokens (token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, scope TEXT NOT NULL, audience TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, scope TEXT NOT NULL, audience TEXT NOT NULL, expires_at TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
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
    if (!hasColumn('execution_plane')) this.ctx.storage.sql.exec("ALTER TABLE jobs ADD COLUMN execution_plane TEXT DEFAULT 'local-daemon'");
    if (!hasColumn('error_details')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN error_details TEXT');
    if (!hasColumn('heartbeat_at')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN heartbeat_at INTEGER');
    const oauthCodeColumns = this.ctx.storage.sql.exec('PRAGMA table_info(oauth_codes)').toArray();
    if (!oauthCodeColumns.some(column => column.name === 'audience')) this.ctx.storage.sql.exec("ALTER TABLE oauth_codes ADD COLUMN audience TEXT NOT NULL DEFAULT ''");
    const oauthTokenColumns = this.ctx.storage.sql.exec('PRAGMA table_info(oauth_tokens)').toArray();
    if (!oauthTokenColumns.some(column => column.name === 'audience')) this.ctx.storage.sql.exec("ALTER TABLE oauth_tokens ADD COLUMN audience TEXT NOT NULL DEFAULT ''");
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_claim ON jobs (status, next_run_at, updated_at, idempotency_key)');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS email_leases_exp ON email_leases (expires_at, provider)');
    this.ctx.storage.sql.exec(`
      DROP TRIGGER IF EXISTS trg_no_false_success_update;
      CREATE TRIGGER trg_no_false_success_update
      BEFORE UPDATE OF status, result_json, last_error, provider ON jobs
      WHEN NEW.status = 'succeeded' AND (
        NEW.result_json IS NULL OR TRIM(NEW.result_json) IN ('', '""', 'null') OR
        NEW.last_error IS NOT NULL OR
        NEW.provider IS NULL OR TRIM(NEW.provider) = '' OR
        NEW.result_json LIKE '%"approved":false%' OR NEW.result_json LIKE '%"approved": false%' OR
        LOWER(NEW.result_json) LIKE '%local execution helper exited%' OR
        LOWER(NEW.result_json) LIKE '%before node started%' OR
        LOWER(NEW.result_json) LIKE '%no command stderr was captured%' OR
        LOWER(NEW.result_json) LIKE '%createprocesswithlogonw failed%' OR
        LOWER(NEW.result_json) LIKE '%provisioning service is unavailable%'
      )
      BEGIN
        SELECT RAISE(ABORT, 'FALSE_SUCCESS_REJECTED');
      END;
    `);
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

  activeDaemonSockets(now = Date.now()) {
    if (typeof this.ctx.getWebSockets !== 'function') return [];
    const active = [];
    for (const ws of this.ctx.getWebSockets('daemon')) {
      if (typeof this.ctx.getWebSocketAutoResponseTimestamp === 'function') {
        const lastAuto = this.ctx.getWebSocketAutoResponseTimestamp(ws);
        if (lastAuto instanceof Date && (now - lastAuto.getTime()) > WS_STALE_MS) {
          try { ws.close(1001, 'stale'); } catch {}
          continue;
        }
      }
      active.push(ws);
    }
    return active;
  }

  broadcastJobAvailable(idempotencyKey, targetAgent = null) {
    const sockets = this.activeDaemonSockets();
    if (!sockets.length) return 0;
    const message = JSON.stringify({ type: 'job_available', idempotency_key: idempotencyKey, target_agent: targetAgent, ts: Date.now() });
    let delivered = 0;
    for (const ws of sockets) {
      try {
        ws.send(message);
        delivered += 1;
      } catch {
        try { ws.close(1011, 'send_failed'); } catch {}
      }
    }
    return delivered;
  }

  recordHopTelemetry(jobId, event, { agent = 'auto', status = 'ok', latencyMs = null, source = 'bridge', extra = null } = {}, now = Date.now()) {
    const detail = JSON.stringify({ job_id: jobId == null ? null : String(jobId), event, agent, status, latency_ms: latencyMs, created_at: now, ...(extra ?? {}) });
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

  dispatchEvent(eventId, source, payload, decision, options = {}) {
    const key = String(eventId);
    const timestamp = Date.now();
    const targetAgent = decision?.target_agent ?? payload?.target_agent ?? null;
    const replyTarget = decision?.reply_target ?? payload?.reply_target ?? null;
    const correlationId = decision?.correlation_id ?? payload?.correlation_id ?? null;
    const executionPlane = options.executionPlane || 'local-daemon';
    const maxQueued = Math.max(1, Number(options.maxQueued ?? this.env.MAX_QUEUED_JOBS ?? 50));

    const outcome = this.ctx.storage.transactionSync(() => {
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

      const mode = this.controlMode();
      if (mode === 'STOPPED') {
        return { blocked: true, status: 'stopped', idempotency_key: key };
      }

      const queuedCount = this.ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM jobs WHERE status = 'queued'").toArray()[0]?.c ?? 0;
      if (queuedCount >= maxQueued) {
        return { queue_full: true, queue_depth: queuedCount, max_queued: maxQueued, retry_after_sec: 30 };
      }

      this.ctx.storage.sql.exec(
        'INSERT INTO inbound_events (transport,event_id,received_at) VALUES (?,?,?) ON CONFLICT (transport, event_id) DO NOTHING',
        source, key, timestamp,
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,target_agent,reply_target,correlation_id,execution_plane,updated_at) VALUES (?,?,?,'queued',?,?,?,?,?)",
        key, payloadJson, decisionJson, targetAgent, replyTarget, correlationId, executionPlane, timestamp,
      );
      this.recordHopTelemetry(key, 'enqueued', { agent: targetAgent ?? 'auto', status: 'queued', source }, timestamp);
      return {
        deduplicated: false,
        idempotency_key: key,
        status: 'queued',
        control_mode: mode,
        daemons_connected: this.activeDaemonSockets(timestamp).length,
      };
    });

    if (!outcome.deduplicated && !outcome.conflict && !outcome.blocked && !outcome.queue_full) {
      this.broadcastJobAvailable(key, targetAgent);
      this.ctx.waitUntil?.(this.scheduleMaintenance(timestamp).catch(() => {}));
    }
    return outcome;
  }

  claimJobForCloud(key, executionPlane = 'cloudflare-edge') {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      if (this.controlMode() !== 'RUNNING') return null;
      const rows = this.ctx.storage.sql.exec(
        "UPDATE jobs SET status='running',attempts=attempts+1,lease_token=COALESCE(lease_token,0)+1,execution_plane=?,lease_until=?,updated_at=? WHERE idempotency_key=? AND status='queued' RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_until,target_agent,reply_target,execution_plane",
        executionPlane, now + DEFAULT_JOB_LEASE_MS, now, key,
      ).toArray();
      const row = rows[0];
      if (!row) return null;
      this.recordHopTelemetry(row.idempotency_key, 'claimed_cloud', { agent: row.target_agent ?? 'auto', status: 'running', source: executionPlane }, now);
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
        execution_plane: row.execution_plane ?? executionPlane,
      };
    });
  }

  markCloudDispatched(key, { provider = 'github-runner', executionPlane = 'github-cloud', leaseMs = 600_000 } = {}) {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE jobs SET provider=?,execution_plane=?,lease_until=?,updated_at=? WHERE idempotency_key=? AND status='running'",
      provider, executionPlane, now + leaseMs, now, key,
    );
    return { updated: true, status: 'running', provider, execution_plane: executionPlane };
  }

  jobStatus(key) {
    const row = this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,lease_token,next_run_at,lease_until,heartbeat_at,last_error,error_details,result_json,provider,target_agent,reply_target,correlation_id,execution_plane,updated_at FROM jobs WHERE idempotency_key=?', key).toArray()[0];
    if (!row) return null;
    return {
      idempotency_key: row.idempotency_key,
      status: row.status,
      attempts: row.attempts,
      lease_token: row.lease_token ?? 0,
      next_run_at: row.next_run_at,
      lease_until: row.lease_until ?? null,
      heartbeat_at: row.heartbeat_at ?? null,
      error: row.last_error,
      error_details: safeJsonParse(row.error_details, null),
      output: safeJsonParse(row.result_json, null),
      provider: row.provider ?? null,
      target_agent: row.target_agent ?? null,
      reply_target: row.reply_target ?? null,
      correlation_id: row.correlation_id ?? null,
      execution_plane: row.execution_plane ?? 'local-daemon',
      updated_at: row.updated_at,
    };
  }

  listJobs({ status = null, provider = null, limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const clauses = [];
    const params = [];
    if (status) { clauses.push('status = ?'); params.push(status); }
    if (provider) { clauses.push('provider = ?'); params.push(provider); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = this.ctx.storage.sql.exec(`SELECT COUNT(*) AS total FROM jobs ${where}`, ...params).toArray()[0]?.total ?? 0;
    const rows = this.ctx.storage.sql.exec(
      `SELECT idempotency_key,status,attempts,lease_token,provider,target_agent,reply_target,execution_plane,last_error,error_details,updated_at FROM jobs ${where} ORDER BY updated_at DESC, idempotency_key ASC LIMIT ? OFFSET ?`,
      ...params, safeLimit, safeOffset,
    ).toArray();
    const jobs = rows.map(row => ({
      idempotency_key: row.idempotency_key,
      status: row.status,
      attempts: row.attempts,
      lease_token: row.lease_token ?? 0,
      provider: row.provider ?? null,
      target_agent: row.target_agent ?? null,
      reply_target: row.reply_target ?? null,
      execution_plane: row.execution_plane ?? 'local-daemon',
      error: row.last_error ?? null,
      error_details: safeJsonParse(row.error_details, null),
      updated_at: row.updated_at,
    }));
    return {
      jobs,
      total,
      limit: safeLimit,
      offset: safeOffset,
      has_more: safeOffset + jobs.length < total,
    };
  }

  purgeJobs({ statuses, prefixes, status, prefix, olderThan = null, olderThanMs = null, actor = 'admin' } = {}) {
    const allowedStatuses = new Set(['queued', 'running', 'retry_wait', 'blocked', 'succeeded', 'dead_letter']);
    const rawStatuses = statuses ?? (status !== undefined ? [status] : undefined);
    const hasExplicitStatusFilter = rawStatuses !== undefined;
    const requestedStatuses = rawStatuses ?? ['dead_letter', 'retry_wait', 'running', 'queued'];
    const validStatuses = (Array.isArray(requestedStatuses) ? requestedStatuses : [requestedStatuses])
      .filter(s => typeof s === 'string' && allowedStatuses.has(s));
    const rawPrefixes = prefixes ?? (prefix !== undefined ? [prefix] : []);
    const safePrefixes = (Array.isArray(rawPrefixes) ? rawPrefixes : [rawPrefixes])
      .filter(p => typeof p === 'string' && p.length > 0);
    const now = Date.now();
    let cutoffTs = null;
    if (olderThanMs !== null && olderThanMs !== undefined && Number.isFinite(Number(olderThanMs)) && Number(olderThanMs) >= 0) {
      cutoffTs = now - Number(olderThanMs);
    } else if (olderThan !== null && olderThan !== undefined && olderThan !== '') {
      const m = typeof olderThan === 'string' ? olderThan.trim().match(/^(\d+)\s*(ms|s|m|h|d)$/i) : null;
      if (m) {
        const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase()];
        cutoffTs = now - Number(m[1]) * mult;
      } else if (Number.isFinite(Number(olderThan))) {
        cutoffTs = Number(olderThan);
      } else {
        const parsedTs = Date.parse(String(olderThan));
        if (Number.isFinite(parsedTs)) cutoffTs = parsedTs;
      }
    }
    const auditId = crypto.randomUUID();
    return this.ctx.storage.transactionSync(() => {
      const all = this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,provider,target_agent,reply_target,last_error,error_details,result_json,execution_plane,updated_at FROM jobs ORDER BY updated_at ASC').toArray();
      const matched = (hasExplicitStatusFilter && validStatuses.length === 0)
        ? []
        : all.filter(row => {
            const statusOk = validStatuses.length === 0 || validStatuses.includes(row.status);
            const prefixOk = safePrefixes.length === 0 || safePrefixes.some(p => row.idempotency_key.startsWith(p));
            const ageOk = cutoffTs === null || row.updated_at <= cutoffTs;
            return statusOk && prefixOk && ageOk;
          });
      for (const row of matched) {
        this.ctx.storage.sql.exec('DELETE FROM jobs WHERE idempotency_key=?', row.idempotency_key);
      }
      this.recordHopTelemetry(null, 'admin_purge', {
        agent: actor,
        status: 'completed',
        source: actor,
        extra: {
          audit_id: auditId,
          deleted_count: matched.length,
          filter: { statuses: validStatuses, prefixes: safePrefixes, older_than_cutoff: cutoffTs },
          ts: now,
        },
      }, now);
      return { purged: matched.length, audit_id: auditId, archived: matched };
    });
  }

  listAudits({ limit = 50, offset = 0, eventType = null } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const clauses = [];
    const params = [];
    if (typeof eventType === 'string' && eventType.trim()) {
      clauses.push('event_type = ?');
      params.push(eventType.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = this.ctx.storage.sql.exec(`SELECT COUNT(*) AS total FROM audit_events ${where}`, ...params).toArray()[0]?.total ?? 0;
    const rows = this.ctx.storage.sql.exec(
      `SELECT seq, event_type, source, detail, recorded_at FROM audit_events ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`,
      ...params, safeLimit, safeOffset,
    ).toArray();
    const audits = rows.map(a => ({
      id: String(a.seq),
      event_type: a.event_type,
      actor: a.source,
      details: safeJsonParse(a.detail, null),
      created_at: new Date(a.recorded_at).toISOString(),
    }));
    return {
      audits,
      total,
      limit: safeLimit,
      offset: safeOffset,
      has_more: safeOffset + audits.length < total,
    };
  }

  claimNextJob(options = {}) {
    const now = Date.now();
    if (this.controlMode() !== 'RUNNING') return null;
    const leaseMs = Math.max(30_000, Number(options.leaseMs) || DEFAULT_JOB_LEASE_MS);
    const targetAgent = typeof options.targetAgent === 'string' && options.targetAgent && options.targetAgent !== 'auto' ? options.targetAgent : null;
    if (targetAgent && CLOUD_ONLY_TARGET_AGENTS.includes(targetAgent)) return null;
    const cloudListSql = CLOUD_ONLY_TARGET_AGENTS.map(a => `'${a}'`).join(',');
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE jobs SET status=CASE WHEN attempts>=3 THEN 'dead_letter' ELSE 'retry_wait' END, next_run_at=CASE WHEN attempts>=3 THEN NULL ELSE ? END, lease_until=NULL, last_error=COALESCE(last_error, 'Worker lease expired before completion'), updated_at=? WHERE status='running' AND lease_until IS NOT NULL AND lease_until<=?",
        now, now, now,
      );
      const selectSql = targetAgent
        ? "SELECT idempotency_key FROM jobs WHERE (status='queued' OR (status='retry_wait' AND next_run_at<=?)) AND attempts<3 AND (target_agent IS NULL OR target_agent='auto' OR target_agent='chatgpt' OR target_agent=?) ORDER BY updated_at,idempotency_key LIMIT 1"
        : `SELECT idempotency_key FROM jobs WHERE (status='queued' OR (status='retry_wait' AND next_run_at<=?)) AND attempts<3 AND (target_agent IS NULL OR target_agent NOT IN (${cloudListSql})) ORDER BY updated_at,idempotency_key LIMIT 1`;
      const rows = targetAgent
        ? this.ctx.storage.sql.exec(`UPDATE jobs SET status='running',attempts=attempts+1,lease_token=COALESCE(lease_token,0)+1,execution_plane='local-daemon',next_run_at=NULL,lease_until=?,updated_at=? WHERE idempotency_key=(${selectSql}) RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_until,target_agent,reply_target`, now + leaseMs, now, now, targetAgent).toArray()
        : this.ctx.storage.sql.exec(`UPDATE jobs SET status='running',attempts=attempts+1,lease_token=COALESCE(lease_token,0)+1,execution_plane='local-daemon',next_run_at=NULL,lease_until=?,updated_at=? WHERE idempotency_key=(${selectSql}) RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_until,target_agent,reply_target`, now + leaseMs, now, now).toArray();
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

  heartbeatJob(key, { lease_token, extend_seconds = 180 } = {}) {
    const now = Date.now();
    const safeExtend = Math.min(300, Math.max(30, Number(extend_seconds) || 180));
    const newLeaseUntil = now + safeExtend * 1000;
    return this.ctx.storage.transactionSync(() => {
      const res = this.ctx.storage.sql.exec(
        "UPDATE jobs SET lease_until=?, heartbeat_at=?, updated_at=? WHERE idempotency_key=? AND status='running' AND lease_token=?",
        newLeaseUntil, now, now, key, Number(lease_token),
      );
      if (res.rowsWritten === 0) {
        return { ok: false, error: 'STALE_LEASE_OR_NOT_RUNNING' };
      }
      return { ok: true, job_id: key, lease_token: Number(lease_token), extended_by: safeExtend, lease_until: newLeaseUntil };
    });
  }

  completeJob(key, { ok, blocked = false, terminal = false, output = '', error = '', error_details = null, provider = null, lease_token = null, latency_ms = null, execution_plane = null }) {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec('SELECT attempts,status,lease_token,payload_json,reply_target,target_agent,execution_plane FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (!row || row.status !== 'running') return { updated: false };
      if (lease_token !== null && lease_token !== undefined && Number(lease_token) !== Number(row.lease_token)) {
        return { updated: false, stale_lease: true, expected_lease_token: row.lease_token };
      }
      const storedPayload = safeJsonParse(row.payload_json, {});
      const storedTask = typeof storedPayload?.task === 'string' ? storedPayload.task : (typeof storedPayload?.text === 'string' ? storedPayload.text : null);
      const plane = execution_plane || row.execution_plane || 'local-daemon';
      const approvedFalse = (() => { try { const parsed = JSON.parse(String(output)); return parsed?.approved === false || parsed?.ok === false; } catch { return false; } })();
      const invalidHelperOutput = HELPER_FAILURE_RE.test(String(output));
      if (ok && (!String(output).trim() || error || !provider || approvedFalse || invalidHelperOutput)) return { updated: false, invalid_success: true };
      if (ok) {
        this.ctx.storage.sql.exec(
          "UPDATE jobs SET status='succeeded',result_json=?,provider=?,execution_plane=?,last_error=NULL,error_details=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?",
          JSON.stringify(output), provider, plane, now, key,
        );
        this.recordHopTelemetry(key, 'succeeded', { agent: provider ?? row.target_agent ?? 'auto', status: 'succeeded', latencyMs: latency_ms, source: plane }, now);
        return { updated: true, status: 'succeeded', attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null, execution_plane: plane };
      }
      const terminalFailure = isTerminalFailure({ error, error_details, output, terminal });
      const dead = row.attempts >= 3 || terminalFailure;
      const status = blocked ? 'blocked' : dead ? 'dead_letter' : 'retry_wait';
      const sanitized = sanitizeDiagnosticError(error, error_details, this.sensitiveValues);
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET status=?,provider=?,execution_plane=?,last_error=?,error_details=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
        status, provider, plane, sanitized.error, sanitized.error_details, status === 'retry_wait' ? now + row.attempts * 60000 : null, now, key,
      );
      this.recordHopTelemetry(key, status, { agent: provider ?? row.target_agent ?? 'auto', status, latencyMs: latency_ms, source: plane, extra: { is_terminal_failure: terminalFailure } }, now);
      return { updated: true, status, is_terminal_failure: terminalFailure, attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null, execution_plane: plane };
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

  registerOAuthClient({ clientId, clientName, redirectUris }) {
    const createdAt = new Date().toISOString();
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)',
      clientId, clientName, JSON.stringify(redirectUris), createdAt,
    );
    return { client_id: clientId, client_name: clientName, redirect_uris: redirectUris, created_at: createdAt };
  }

  getOAuthClient(clientId) {
    const row = this.ctx.storage.sql.exec('SELECT client_id, client_name, redirect_uris_json, created_at FROM oauth_clients WHERE client_id=?', clientId).toArray()[0];
    if (!row) return null;
    return { client_id: row.client_id, client_name: row.client_name, redirect_uris: safeJsonParse(row.redirect_uris_json, []), created_at: row.created_at };
  }

  createOAuthCode({ code, clientId, redirectUri, codeChallenge, codeChallengeMethod = 'S256', scope, audience = '', expiresAt }) {
    this.ctx.storage.sql.exec(
      'INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, code_challenge_method, scope, audience, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
      code, clientId, redirectUri, codeChallenge, codeChallengeMethod, scope, audience, expiresAt,
    );
    return { ok: true };
  }

  consumeOAuthCode({ code, clientId, redirectUri, computedChallenge }) {
    const nowIso = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec('SELECT code, client_id, redirect_uri, code_challenge, scope, audience, expires_at, used FROM oauth_codes WHERE code=?', code).toArray()[0];
      if (!row || row.used !== 0) return { ok: false, reason: 'Authorization code already used or invalid' };
      if (row.client_id !== clientId || row.redirect_uri !== redirectUri) return { ok: false, reason: 'Client or redirect_uri mismatch' };
      if (row.expires_at <= nowIso) return { ok: false, reason: 'Authorization code expired' };
      if (row.code_challenge !== computedChallenge) return { ok: false, reason: 'PKCE verification failed' };
      this.ctx.storage.sql.exec('UPDATE oauth_codes SET used = 1 WHERE code=?', code);
      return { ok: true, scope: row.scope, audience: row.audience };
    });
  }

  storeOAuthToken({ tokenHash, clientId, scope, audience = '', expiresAt, refreshTokenHash = null, refreshExpiresAt = null }) {
    const createdAt = new Date().toISOString();
    this.ctx.storage.sql.exec(
      'INSERT INTO oauth_tokens (token_hash, client_id, scope, audience, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
      tokenHash, clientId, scope, audience, expiresAt, createdAt,
    );
    if (refreshTokenHash && refreshExpiresAt) this.ctx.storage.sql.exec(
      'INSERT INTO oauth_refresh_tokens (token_hash, client_id, scope, audience, expires_at, consumed, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
      refreshTokenHash, clientId, scope, audience, refreshExpiresAt, createdAt,
    );
    return { ok: true };
  }

  rotateOAuthRefreshToken({ refreshTokenHash, newAccessTokenHash, newRefreshTokenHash, clientId, audience = null, accessExpiresAt, refreshExpiresAt }) {
    const nowIso = new Date().toISOString();
    const createdAt = nowIso;
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec('SELECT client_id, scope, audience, expires_at, consumed FROM oauth_refresh_tokens WHERE token_hash=?', refreshTokenHash).toArray()[0];
      if (!row || row.consumed !== 0 || row.expires_at <= nowIso || row.client_id !== clientId || (audience && row.audience !== audience)) return { ok: false };
      const updated = this.ctx.storage.sql.exec('UPDATE oauth_refresh_tokens SET consumed=1 WHERE token_hash=? AND consumed=0', refreshTokenHash);
      if (updated.rowsWritten !== 1) return { ok: false };
      this.ctx.storage.sql.exec('INSERT INTO oauth_tokens (token_hash, client_id, scope, audience, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', newAccessTokenHash, row.client_id, row.scope, row.audience, accessExpiresAt, createdAt);
      this.ctx.storage.sql.exec('INSERT INTO oauth_refresh_tokens (token_hash, client_id, scope, audience, expires_at, consumed, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', newRefreshTokenHash, row.client_id, row.scope, row.audience, refreshExpiresAt, createdAt);
      return { ok: true, scope: row.scope, audience: row.audience };
    });
  }

  verifyOAuthToken(tokenHash) {
    const nowIso = new Date().toISOString();
    const row = this.ctx.storage.sql.exec('SELECT client_id, scope, audience, expires_at, revoked FROM oauth_tokens WHERE token_hash=?', tokenHash).toArray()[0];
    if (!row || row.revoked !== 0 || row.expires_at <= nowIso) return { valid: false };
    return { valid: true, client_id: row.client_id, scope: row.scope, audience: row.audience };
  }

  status() {
    const counts = this.ctx.storage.sql.exec('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status').toArray();
    const email = this.ctx.storage.sql.exec(`SELECT p.provider,p.daily_cap,p.max_inflight,p.inflight,p.cooldown_until,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider`, Date.now() - 86400000).toArray();
    const audits = this.ctx.storage.sql.exec('SELECT seq, event_type, source, detail, recorded_at FROM audit_events ORDER BY seq DESC LIMIT 5').toArray();
    const wsConnected = this.activeDaemonSockets().length;
    return {
      control_mode: this.controlMode(),
      daemons_connected: wsConnected,
      jobs: Object.fromEntries(counts.map(row => [row.status, row.count])),
      dead_letter: counts.find(row => row.status === 'dead_letter')?.count ?? 0,
      email,
      circuit_breakers: email.map(({ provider, cooldown_until }) => ({ provider, open: cooldown_until > Date.now(), cooldown_until })),
      recent_audits: audits.map(a => ({ id: String(a.seq), event_type: a.event_type, actor: a.source, details: safeJsonParse(a.detail, null), created_at: new Date(a.recorded_at).toISOString() })),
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
      const recorded = Boolean(ok && typeof messageId === 'string' && messageId.trim());
      if (recorded) {
        this.ctx.storage.sql.exec('INSERT OR IGNORE INTO email_send_log (id, provider, sent_at) VALUES (?, ?, ?)', messageId.trim(), lease.provider, now);
      }
      if (rateLimited) {
        this.ctx.storage.sql.exec('UPDATE email_providers SET cooldown_until=? WHERE provider=?', now + 16 * 60 * 1000, lease.provider);
      }
      return { released: true, provider: lease.provider, recorded, rate_limited: Boolean(rateLimited) };
    });
  }

  failJob(key, error, details = null, terminal = false) {
    const row = this.ctx.storage.sql.exec('SELECT attempts FROM jobs WHERE idempotency_key=?', key).toArray()[0];
    if (!row) return null;
    const attempts = row.attempts + 1;
    const terminalFailure = isTerminalFailure({ error, error_details: details, terminal });
    const status = (attempts >= 3 || terminalFailure) ? 'dead_letter' : 'retry_wait';
    const sanitized = sanitizeDiagnosticError(error, details, this.sensitiveValues);
    this.ctx.storage.sql.exec(
      'UPDATE jobs SET attempts=?,status=?,last_error=?,error_details=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
      attempts, status, sanitized.error, sanitized.error_details, status === 'retry_wait' ? Date.now() + attempts * 60000 : null, Date.now(), key,
    );
    return { attempts, status, is_terminal_failure: terminalFailure };
  }

  pruneExpired(now = Date.now(), retentionMs = DEFAULT_RETENTION_MS) {
    const cutoff = now - retentionMs;
    return this.ctx.storage.transactionSync(() => {
      this.syncEmailInflight(now);
      const inbound = this.ctx.storage.sql.exec('DELETE FROM inbound_events WHERE received_at < ?', cutoff).rowsWritten;
      const slack = this.ctx.storage.sql.exec('DELETE FROM slack_inbox WHERE received_at < ?', cutoff).rowsWritten;
      const emailLogs = this.ctx.storage.sql.exec('DELETE FROM email_send_log WHERE sent_at < ?', cutoff).rowsWritten;
      const jobs = this.ctx.storage.sql.exec("DELETE FROM jobs WHERE status IN ('succeeded', 'dead_letter', 'blocked') AND updated_at < ?", cutoff).rowsWritten;
      const audits = this.ctx.storage.sql.exec('DELETE FROM audit_events WHERE seq NOT IN (SELECT seq FROM audit_events ORDER BY seq DESC LIMIT ?)', MAX_AUDIT_ROWS).rowsWritten;
      const oauthCodes = this.ctx.storage.sql.exec('DELETE FROM oauth_codes WHERE expires_at < ?', new Date(now).toISOString()).rowsWritten;
      const oauthTokens = this.ctx.storage.sql.exec('DELETE FROM oauth_tokens WHERE expires_at < ?', new Date(now).toISOString()).rowsWritten;
      return { inbound, slack, emailLogs, jobs, audits, oauthCodes, oauthTokens };
    });
  }

  async alarm() {
    const now = Date.now();
    this.pruneExpired(now);
    await this.scheduleMaintenance(now);
  }
}

export default { fetch: handleIngress };

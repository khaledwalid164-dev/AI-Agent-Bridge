import { DurableObject } from 'cloudflare:workers';
import migrations from '../migrations/0001-operational-state.sql';
import slackInbox from '../migrations/0002-slack-inbox.sql';
import { handleIngress } from './ingress.mjs';
import { redactSensitiveText } from './security.mjs';

const JOB_LEASE_MS = 4 * 60 * 1000;
const EMAIL_LEASE_MS = 5 * 60 * 1000;

export class BridgeState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sensitiveValues = Object.entries(env)
      .filter(([name, value]) => /SECRET|TOKEN|API_KEY|DISPATCH_KEY/i.test(name) && typeof value === 'string')
      .map(([, value]) => value);
    this.ctx.storage.sql.exec(migrations);
    this.ctx.storage.sql.exec(slackInbox);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (idempotency_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, decision_json TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER, last_error TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_providers (provider TEXT PRIMARY KEY, daily_cap INTEGER NOT NULL, max_inflight INTEGER NOT NULL, inflight INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO email_providers(provider,daily_cap,max_inflight) VALUES ('gmail',350,10),('outlook',150,3);
      CREATE TABLE IF NOT EXISTS email_send_log (id TEXT PRIMARY KEY, provider TEXT NOT NULL, sent_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_route_leases (lease_id TEXT PRIMARY KEY, provider TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    `);
    const columns = this.ctx.storage.sql.exec('PRAGMA table_info(jobs)').toArray();
    if (!columns.some(column => column.name === 'result_json')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN result_json TEXT');
    if (!columns.some(column => column.name === 'provider')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN provider TEXT');
    if (!columns.some(column => column.name === 'claim_token')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN claim_token TEXT');
    if (!columns.some(column => column.name === 'lease_until')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN lease_until INTEGER');
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM email_route_leases WHERE expires_at<=?', Date.now());
      this.ctx.storage.sql.exec('UPDATE email_providers SET inflight=(SELECT COUNT(*) FROM email_route_leases l WHERE l.provider=email_providers.provider AND l.expires_at>?)', Date.now());
    });
  }

  recordSlackEvent(event) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO slack_inbox (event_id, event_json, received_at) VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING',
      event.eventId, JSON.stringify(event), Date.now(),
    );
    return result.rowsWritten > 0;
  }

  claimEvent(eventId, source) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO inbound_events (transport, event_id, received_at) VALUES (?, ?, ?) ON CONFLICT (transport, event_id) DO NOTHING',
      source, eventId, Date.now(),
    );
    return result.rowsWritten > 0;
  }

  enqueue(key, payload, decision) {
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO jobs (idempotency_key,payload_json,decision_json,status,updated_at) VALUES (?,?,?,\'queued\',?)', key, JSON.stringify(payload), JSON.stringify(decision), Date.now());
    return this.ctx.storage.sql.exec('SELECT status FROM jobs WHERE idempotency_key=?', key).toArray()[0];
  }

  dispatchEvent(eventId, source, payload, decision) {
    const key = String(eventId);
    const timestamp = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        'INSERT INTO inbound_events (transport,event_id,received_at) VALUES (?,?,?) ON CONFLICT (transport,event_id) DO NOTHING',
        source, key, timestamp,
      );
      const payloadJson = JSON.stringify(payload);
      const decisionJson = JSON.stringify(decision);
      const existing = this.ctx.storage.sql.exec('SELECT payload_json,decision_json,status FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (existing) {
        if (existing.payload_json !== payloadJson || existing.decision_json !== decisionJson) {
          return { conflict: true, status: existing.status };
        }
        return { deduplicated: true, status: existing.status };
      }
      this.ctx.storage.sql.exec(
        "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,updated_at) VALUES (?,?,?,'queued',?)",
        key, payloadJson, decisionJson, timestamp,
      );
      return { deduplicated: false, status: 'queued' };
    });
  }

  jobStatus(key) {
    const row = this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,next_run_at,last_error,result_json,provider,updated_at FROM jobs WHERE idempotency_key=?', key).toArray()[0];
    if (!row) return null;
    return {
      idempotency_key: row.idempotency_key, status: row.status, attempts: row.attempts,
      next_run_at: row.next_run_at, error: row.last_error,
      output: row.result_json == null ? null : JSON.parse(row.result_json), provider: row.provider ?? null, updated_at: row.updated_at,
    };
  }

  claimNextJob() {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`UPDATE jobs SET status=CASE WHEN attempts>=3 THEN 'dead_letter' ELSE 'retry_wait' END,last_error='Worker lease expired',next_run_at=CASE WHEN attempts>=3 THEN NULL ELSE ? END,claim_token=NULL,lease_until=NULL,updated_at=? WHERE status='running' AND COALESCE(lease_until,updated_at+?)<=?`, now, now, JOB_LEASE_MS, now);
      const claimToken = crypto.randomUUID();
      const leaseUntil = now + JOB_LEASE_MS;
      const rows = this.ctx.storage.sql.exec(`UPDATE jobs SET status='running',attempts=attempts+1,next_run_at=NULL,claim_token=?,lease_until=?,updated_at=? WHERE idempotency_key=(SELECT idempotency_key FROM jobs WHERE (status='queued' OR (status='retry_wait' AND next_run_at<=?)) AND attempts<3 ORDER BY updated_at,idempotency_key LIMIT 1) RETURNING idempotency_key,payload_json,decision_json,status,attempts,claim_token,lease_until`, claimToken, leaseUntil, now, now).toArray();
      const row = rows[0];
      return row ? { idempotency_key: row.idempotency_key, payload: JSON.parse(row.payload_json), decision: JSON.parse(row.decision_json), status: row.status, attempts: row.attempts, claim_token: row.claim_token, lease_until: row.lease_until } : null;
    });
  }

  completeJob(key, { ok, blocked = false, output = '', error = '', provider = null, claim_token = null }) {
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec('SELECT attempts,status,claim_token FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (!row || row.status !== 'running' || row.claim_token !== claim_token) return { updated: false, error: 'stale or missing claim token' };
      if (blocked) {
        if (ok) return { updated: false, error: 'blocked completion cannot be successful' };
        this.ctx.storage.sql.exec('UPDATE jobs SET status=\\'blocked\\',result_json=?,provider=?,last_error=?,claim_token=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?', JSON.stringify(redactSensitiveText(output, this.sensitiveValues)), provider, redactSensitiveText(error, this.sensitiveValues), Date.now(), key);
        return { updated: true, status: 'blocked', attempts: row.attempts };
      }
      if (ok) {
        this.ctx.storage.sql.exec('UPDATE jobs SET status=\\'succeeded\\',result_json=?,provider=?,last_error=NULL,claim_token=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?', JSON.stringify(redactSensitiveText(output, this.sensitiveValues)), provider, Date.now(), key);
        return { updated: true, status: 'succeeded', attempts: row.attempts };
      }
      const dead = row.attempts >= 3;
      const status = dead ? 'dead_letter' : 'retry_wait';
      this.ctx.storage.sql.exec('UPDATE jobs SET status=?,last_error=?,next_run_at=?,claim_token=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?', status, redactSensitiveText(error, this.sensitiveValues), dead ? null : Date.now() + row.attempts * 60000, Date.now(), key);
      return { updated: true, status, attempts: row.attempts };
    });
  }
  status() {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM email_route_leases WHERE expires_at<=?', now);
      this.ctx.storage.sql.exec('UPDATE email_providers SET inflight=(SELECT COUNT(*) FROM email_route_leases l WHERE l.provider=email_providers.provider AND l.expires_at>?)', now);
      const counts = this.ctx.storage.sql.exec('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status').toArray();
      const email = this.ctx.storage.sql.exec('SELECT p.provider,p.daily_cap,p.max_inflight,p.inflight,p.cooldown_until,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider', now - 86400000).toArray();
      return { jobs: Object.fromEntries(counts.map(row => [row.status, row.count])), dead_letter: counts.find(row => row.status === 'dead_letter')?.count ?? 0, email, circuit_breakers: email.map(({ provider, cooldown_until }) => ({ provider, open: cooldown_until > now, cooldown_until })) };
    });
  }
  routeEmail() {
    const now=Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM email_route_leases WHERE expires_at<=?',now);
      this.ctx.storage.sql.exec('UPDATE email_providers SET inflight=(SELECT COUNT(*) FROM email_route_leases l WHERE l.provider=email_providers.provider AND l.expires_at>?)',now);
      const rows=this.ctx.storage.sql.exec(`SELECT p.*,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider ORDER BY (CAST(COUNT(l.id) AS REAL)/p.daily_cap + CAST(p.inflight AS REAL)/p.max_inflight) ASC`,now-86400000).toArray();
      const row=rows.find(p=>p.inflight<p.max_inflight&&p.cooldown_until<=now&&p.used_24h<p.daily_cap);
      if(!row)return null;
      const leaseId=crypto.randomUUID(); const expiresAt=now+EMAIL_LEASE_MS;
      this.ctx.storage.sql.exec('INSERT INTO email_route_leases (lease_id,provider,created_at,expires_at) VALUES (?,?,?,?)',leaseId,row.provider,now,expiresAt);
      this.ctx.storage.sql.exec('UPDATE email_providers SET inflight=inflight+1 WHERE provider=?',row.provider);
      return {provider:row.provider,lease_id:leaseId,expires_at:expiresAt,max_inflight:row.max_inflight};
    });
  }

  releaseEmailLease(leaseId) {
    const now=Date.now();
    return this.ctx.storage.transactionSync(() => {
      const lease=this.ctx.storage.sql.exec('SELECT provider FROM email_route_leases WHERE lease_id=? AND expires_at>?',leaseId,now).toArray()[0];
      if(!lease)return {released:false};
      this.ctx.storage.sql.exec('DELETE FROM email_route_leases WHERE lease_id=?',leaseId);
      this.ctx.storage.sql.exec('UPDATE email_providers SET inflight=(SELECT COUNT(*) FROM email_route_leases l WHERE l.provider=email_providers.provider AND l.expires_at>?)',now);
      return {released:true,provider:lease.provider};
    });
  }

  failJob(key,error) {
    const row=this.ctx.storage.sql.exec('SELECT attempts FROM jobs WHERE idempotency_key=?',key).toArray()[0];
    if(!row)return null;
    const attempts=row.attempts+1; const status=attempts>=3?'dead_letter':'retry_wait';
    this.ctx.storage.sql.exec('UPDATE jobs SET attempts=?,status=?,last_error=?,next_run_at=?,claim_token=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?',attempts,status,redactSensitiveText(error,this.sensitiveValues),status==='retry_wait'?Date.now()+attempts*60000:null,Date.now(),key);
    return {attempts,status};
  }
}

export default { fetch: handleIngress };

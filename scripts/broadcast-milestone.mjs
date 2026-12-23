#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPublicUrl, readBoundedJsonBody, redactSensitiveText } from '../src/security.mjs'; // round14 capped upstream bodies
import { atomicWriteAndRename, postLiveChatMessage, withFileMutex } from './agent-live-sync.mjs';
import { readVaultSecrets } from './lib/vault-secret.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SLACK_CHANNEL = '';
const DEFAULT_NOTION_LEDGER_DB = '';
const DEFAULT_NOTION_DAILY_OPS_DB = '';
const DEFAULT_GITHUB_REPO = '';
const NOTION_VERSION = '2022-06-28';

const SECRET_TOKEN_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|ntn_[A-Za-z0-9_-]{16,}|lin_api_[A-Za-z0-9_-]{12,}|(?:cfut|cfat)_[A-Za-z0-9_-]{16,}|cpat_[A-Za-z0-9_-]{12,}|secret_[A-Za-z0-9_-]{6,}|ab_oauth_(?:refresh_)?[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,})\b/g;

export function redactForBroadcast(text, extraSecrets = []) {
  let value = String(text ?? '');
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      value = value.replaceAll(secret, '[REDACTED]');
    }
  }
  value = value
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]+/gi, '$1 [REDACTED]')
    .replace(SECRET_TOKEN_RE, '[REDACTED]');
  return redactSensitiveText(value, extraSecrets, Infinity);
}

function parseJsonc(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, '$1'));
}

async function loadRepoBroadcastVars(repoRoot) {
  try {
    const raw = await readFile(path.join(repoRoot, 'wrangler.jsonc'), 'utf8');
    const cfg = parseJsonc(raw);
    const vars = cfg?.vars && typeof cfg.vars === 'object' ? cfg.vars : {};
    return {
      slackChannelId: String(vars.SLACK_CHANNEL_ID || DEFAULT_SLACK_CHANNEL).trim(),
      notionLedgerDb: String(vars.NOTION_DB_AGENT_LEDGER || DEFAULT_NOTION_LEDGER_DB).trim(),
      notionDailyOpsDb: String(vars.NOTION_DB_DAILY_OPS || DEFAULT_NOTION_DAILY_OPS_DB).trim(),
      githubRepo: String(vars.GITHUB_REPO || DEFAULT_GITHUB_REPO).trim(),
    };
  } catch {
    return {
      slackChannelId: DEFAULT_SLACK_CHANNEL,
      notionLedgerDb: DEFAULT_NOTION_LEDGER_DB,
      notionDailyOpsDb: DEFAULT_NOTION_DAILY_OPS_DB,
      githubRepo: DEFAULT_GITHUB_REPO,
    };
  }
}

export function buildBroadcastPayloads({
  title,
  summary,
  commit = '',
  versionId = '',
  testsSummary = '',
  nextSteps = '',
  timestamp = new Date().toISOString(),
} = {}, extraSecrets = []) {
  const cleanTitle = redactForBroadcast(String(title || '').trim(), extraSecrets).slice(0, 180);
  const cleanSummary = redactForBroadcast(String(summary || '').trim(), extraSecrets).slice(0, 2000);
  if (!cleanTitle || !cleanSummary) {
    throw new Error('title and summary are required for milestone broadcast');
  }
  const rawCommit = String(commit || '').trim();
  const shortCommit = /^[0-9a-f]{13,64}$/i.test(rawCommit) ? rawCommit.slice(0, 12) : rawCommit;
  const cleanCommit = redactForBroadcast(shortCommit, extraSecrets).slice(0, 64);
  const cleanVersion = redactForBroadcast(String(versionId || '').trim(), extraSecrets).slice(0, 80);
  const cleanTests = redactForBroadcast(String(testsSummary || '').trim(), extraSecrets).slice(0, 600);
  const cleanNext = redactForBroadcast(String(nextSteps || '').trim(), extraSecrets).slice(0, 600);
  const ts = String(timestamp || new Date().toISOString());

  const metaParts = [
    `Timestamp: \`${ts}\``,
    cleanCommit ? `Commit: \`${cleanCommit}\`` : '',
    cleanVersion ? `Worker: \`${cleanVersion}\`` : '',
  ].filter(Boolean);

  const markdownEntry = [
    `## ${ts.slice(0, 10)} — ${cleanTitle}`,
    '',
    `- **Metadata:** ${metaParts.join(' | ')}`,
    `- **Summary:** ${cleanSummary}`,
    cleanTests ? `- **Verification:** ${cleanTests}` : '',
    cleanNext ? `- **Next Steps:** ${cleanNext}` : '',
    '',
  ].filter(line => line !== '').join('\n') + '\n';

  const memoryLine = `- [${ts}] **${cleanTitle}**: ${cleanSummary.replace(/\s+/g, ' ').slice(0, 220)}${cleanCommit ? ` (commit \`${cleanCommit}\`)` : ''}${cleanVersion ? ` (worker \`${cleanVersion}\`)` : ''}`;

  const liveChatMessage = [
    `MILESTONE: ${cleanTitle}`,
    cleanSummary.replace(/\s+/g, ' ').slice(0, 420),
    cleanCommit ? `commit=${cleanCommit}` : '',
    cleanVersion ? `worker=${cleanVersion}` : '',
    cleanTests ? `tests=${cleanTests.replace(/\s+/g, ' ').slice(0, 180)}` : '',
  ].filter(Boolean).join(' | ');

  const slackText = [
    `*[AI-Agent-Bridge Milestone]* *${cleanTitle}*`,
    cleanSummary,
    [
      cleanCommit ? `Commit: \`${cleanCommit}\`` : '',
      cleanVersion ? `Worker: \`${cleanVersion}\`` : '',
      cleanTests ? `Tests: ${cleanTests}` : '',
    ].filter(Boolean).join(' | '),
    cleanNext ? `Next: ${cleanNext}` : '',
  ].filter(Boolean).join('\n');

  const notionTitle = `${ts.slice(0, 10)} — ${cleanTitle}`.slice(0, 180);
  const notionLines = [
    `Timestamp: ${ts}`,
    cleanCommit ? `Commit: ${cleanCommit}` : '',
    cleanVersion ? `Worker Version: ${cleanVersion}` : '',
    `Summary: ${cleanSummary}`,
    cleanTests ? `Verification: ${cleanTests}` : '',
    cleanNext ? `Next Steps: ${cleanNext}` : '',
  ].filter(Boolean);

  const githubTitle = `[Milestone] ${cleanTitle}`.slice(0, 180);
  const githubBody = markdownEntry;

  const linearTitle = `[Bridge Milestone] ${cleanTitle}`.slice(0, 180);
  const linearDescription = markdownEntry;

  return {
    timestamp: ts,
    title: cleanTitle,
    summary: cleanSummary,
    commit: cleanCommit,
    versionId: cleanVersion,
    testsSummary: cleanTests,
    nextSteps: cleanNext,
    markdownEntry,
    memoryLine,
    liveChatMessage,
    slackText,
    notionTitle,
    notionLines,
    githubTitle,
    githubBody,
    linearTitle,
    linearDescription,
  };
}

async function appendLocalMilestoneDocs(repoRoot, payloads) {
  const auditPath = path.join(repoRoot, 'docs', 'SYSTEM_AUDIT_HISTORY.md');
  const auditHeader = '# AI-Agent-Bridge — System Audit & Milestone History\n\nChronological record of verified milestones, releases, security audits, and operational deployments. Zero plaintext secrets.\n\n';
  await withFileMutex(`${auditPath}.lock`, async () => {
    await mkdir(path.dirname(auditPath), { recursive: true });
    let existing = '';
    try { existing = await readFile(auditPath, 'utf8'); } catch {}
    const base = existing ? (existing.endsWith('\n') ? existing : `${existing}\n`) : auditHeader;
    await atomicWriteAndRename(auditPath, `${base}${payloads.markdownEntry}`);
  });

  const memPath = path.join(repoRoot, '.agents', 'PROJECT_MEMORY.md');
  if (existsSync(memPath)) {
    await withFileMutex(`${memPath}.lock`, async () => {
      const current = await readFile(memPath, 'utf8');
      const lines = current.split(/\r?\n/);
      let sectionIdx = lines.findIndex(l => /^##\s+Recent Milestones\b/i.test(l));
      if (sectionIdx === -1) {
        if (lines.length && lines[lines.length - 1] !== '') lines.push('');
        lines.push('## Recent Milestones');
        sectionIdx = lines.length - 1;
      }
      lines.splice(sectionIdx + 1, 0, payloads.memoryLine);
      while (lines.length > 142) {
        const lastMilestoneIdx = lines.findLastIndex((l, idx) => idx > sectionIdx && l.startsWith('- ['));
        if (lastMilestoneIdx <= sectionIdx) break;
        lines.splice(lastMilestoneIdx, 1);
      }
      await atomicWriteAndRename(memPath, `${lines.join('\n').replace(/\n+$/, '')}\n`);
    });
  }
  return { ok: true, audit_path: 'docs/SYSTEM_AUDIT_HISTORY.md', memory_updated: existsSync(memPath) };
}

async function postSlackMilestone({ token, channelId, text, fetchImpl }) {
  if (!token) return { ok: false, skipped: true, reason: 'missing_slack_token' };
  if (!channelId) return { ok: false, skipped: true, reason: 'missing_slack_channel_id' };
  const url = assertPublicUrl('https://slack.com/api/chat.postMessage');
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ channel: channelId, text, unfurl_links: false }),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const data = await readBoundedJsonBody(res, 262144).catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    return { ok: false, status: res.status, error: data?.error || `http_${res.status}` };
  }
  return { ok: true, status: res.status, channel: data?.channel || channelId, ts: data?.ts || null };
}

async function createNotionPageInDb({ token, dbId, payloads, harness, fetchImpl }) {
  const getDbUrl = assertPublicUrl(`https://api.notion.com/v1/databases/${encodeURIComponent(dbId)}`);
  const dbRes = await fetchImpl(getDbUrl, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, 'Notion-Version': NOTION_VERSION },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  if (!dbRes.ok) {
    return { ok: false, database_id: dbId, status: dbRes.status, error: `db_lookup_http_${dbRes.status}` };
  }
  const dbJson = await readBoundedJsonBody(dbRes, 262144).catch(() => ({}));
  const props = dbJson?.properties && typeof dbJson.properties === 'object' ? dbJson.properties : {};
  let titleKey = 'Name';
  let dateKey = null;
  let sourceKey = null;
  for (const [name, meta] of Object.entries(props)) {
    if (meta?.type === 'title') titleKey = name;
    else if (!dateKey && meta?.type === 'date') dateKey = name;
    else if (!sourceKey && meta?.type === 'rich_text' && /^(?:source|agent|harness|summary)$/i.test(name)) sourceKey = name;
  }

  const pageProps = {
    [titleKey]: { title: [{ text: { content: payloads.notionTitle.slice(0, 200) } }] },
  };
  if (dateKey) pageProps[dateKey] = { date: { start: payloads.timestamp } };
  if (sourceKey) {
    const content = /^summary$/i.test(sourceKey) ? payloads.summary.slice(0, 1800) : harness;
    pageProps[sourceKey] = { rich_text: [{ text: { content } }] };
  }

  const createUrl = assertPublicUrl('https://api.notion.com/v1/pages');
  const pageRes = await fetchImpl(createUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      parent: { database_id: dbId },
      properties: pageProps,
      children: payloads.notionLines.map(line => ({
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: line.slice(0, 1900) } }] },
      })),
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const pageData = await readBoundedJsonBody(pageRes, 262144).catch(() => ({}));
  if (!pageRes.ok) {
    return { ok: false, database_id: dbId, status: pageRes.status, error: pageData?.message || `page_create_http_${pageRes.status}` };
  }
  return { ok: true, database_id: dbId, page_id: pageData?.id || null, url: pageData?.url || null };
}

async function postNotionMilestone({ token, dbIds, payloads, harness, fetchImpl }) {
  if (!token) return { ok: false, skipped: true, reason: 'missing_notion_token' };
  const validDbs = dbIds.filter(Boolean);
  if (validDbs.length === 0) return { ok: false, skipped: true, reason: 'missing_notion_database_id' };
  const results = [];
  for (const dbId of validDbs) {
    try {
      results.push(await createNotionPageInDb({ token, dbId, payloads, harness, fetchImpl }));
    } catch (err) {
      results.push({ ok: false, database_id: dbId, error: err?.message || 'notion_error' });
    }
  }
  return { ok: results.some(r => r.ok), pages: results };
}

async function postGithubMilestone({ token, repo, payloads, issueNumber = null, fetchImpl }) {
  if (!token) return { ok: false, skipped: true, reason: 'missing_github_token' };
  if (!repo) return { ok: false, skipped: true, reason: 'missing_github_repo' };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return { ok: false, error: 'invalid_github_repo' };
  }
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'AI-Agent-Bridge-Broadcast',
    'content-type': 'application/json',
  };

  let targetIssue = Number.isInteger(issueNumber) && issueNumber > 0 ? issueNumber : null;
  if (!targetIssue) {
    const listUrl = assertPublicUrl(`https://api.github.com/repos/${repo}/issues?state=open&per_page=20`);
    const listRes = await fetchImpl(listUrl, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    if (listRes.ok) {
      const issues = await readBoundedJsonBody(listRes, 262144).catch(() => []);
      if (Array.isArray(issues)) {
        const ledger = issues.find(item => !item.pull_request && /Milestone Ledger/i.test(String(item.title || '')));
        if (ledger?.number) targetIssue = ledger.number;
      }
    }
  }

  if (targetIssue) {
    const commentUrl = assertPublicUrl(`https://api.github.com/repos/${repo}/issues/${targetIssue}/comments`);
    const res = await fetchImpl(commentUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: payloads.githubBody }),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const data = await readBoundedJsonBody(res, 262144).catch(() => ({}));
    return res.ok
      ? { ok: true, mode: 'comment', issue_number: targetIssue, comment_id: data?.id || null }
      : { ok: false, status: res.status, error: data?.message || `github_http_${res.status}` };
  }

  const createUrl = assertPublicUrl(`https://api.github.com/repos/${repo}/issues`);
  const res = await fetchImpl(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: '[AI-Agent-Bridge] Milestone Ledger', body: payloads.githubBody }),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const data = await readBoundedJsonBody(res, 262144).catch(() => ({}));
  return res.ok
    ? { ok: true, mode: 'issue', issue_number: data?.number || null }
    : { ok: false, status: res.status, error: data?.message || `github_http_${res.status}` };
}

async function postLinearMilestone({ token, payloads, issueId = null, fetchImpl }) {
  if (!token) return { ok: false, skipped: true, reason: 'missing_linear_key' };
  const endpoint = assertPublicUrl('https://api.linear.app/graphql');
  const headers = { authorization: token, 'content-type': 'application/json' };
  const runGql = async (query, variables = {}) => {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const json = await readBoundedJsonBody(res, 262144).catch(() => ({}));
    return { ok: res.ok && !json?.errors?.length, status: res.status, data: json?.data, errors: json?.errors };
  };

  if (issueId) {
    const res = await runGql(
      'mutation CommentMilestone($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success comment { id } } }',
      { issueId, body: payloads.linearDescription },
    );
    return res.ok && res.data?.commentCreate?.success
      ? { ok: true, mode: 'comment', comment_id: res.data.commentCreate.comment?.id || null }
      : { ok: false, status: res.status, error: res.errors?.[0]?.message || 'linear_comment_failed' };
  }

  const meta = await runGql('query LinearMeta { teams(first: 1) { nodes { id name } } projects(first: 10) { nodes { id name } } }');
  if (!meta.ok) {
    return { ok: false, status: meta.status, error: meta.errors?.[0]?.message || 'linear_meta_failed' };
  }
  const team = meta.data?.teams?.nodes?.[0];
  if (!team?.id) return { ok: false, error: 'linear_no_team_found' };
  const projects = meta.data?.projects?.nodes || [];
  const project = projects.find(p => /P-KHA-1/.test(String(p.name || '')) || (String(p.name || '') === 'AI-Agent-Bridge')) || null;
  if (!project?.id) return { ok: false, error: 'linear_project_not_found' }; // fail closed: no orphan/duplicate posts

  const created = await runGql(
    'mutation CreateMilestone($teamId: String!, $title: String!, $description: String!, $projectId: String) { issueCreate(input: { teamId: $teamId, title: $title, description: $description, projectId: $projectId }) { success issue { id identifier url } } }',
    { teamId: team.id, title: payloads.linearTitle, description: payloads.linearDescription, ...(project?.id ? { projectId: project.id } : {}) },
  );
  return created.ok && created.data?.issueCreate?.success
    ? { ok: true, mode: 'issue', issue_id: created.data.issueCreate.issue?.id || null, identifier: created.data.issueCreate.issue?.identifier || null }
    : { ok: false, status: created.status, error: created.errors?.[0]?.message || 'linear_issue_failed' };
}

export async function broadcastMilestone({
  title,
  summary,
  commit = '',
  versionId = '',
  testsSummary = '',
  nextSteps = '',
  repoRoot = DEFAULT_ROOT,
  harness = 'antigravity',
  env = process.env,
  fetchImpl = globalThis.fetch,
  useVault = true,
  dryRun = false,
  skipLocal = false,
  includeDailyOps = false,
  githubIssueNumber = null,
  linearIssueId = null,
  now = () => new Date(),
} = {}) {
  const cfg = await loadRepoBroadcastVars(repoRoot);
  const vaultSecrets = (useVault && !dryRun)
    ? readVaultSecrets(['BRIDGE_MASTER_TOKEN', 'SLACK_BOT_TOKEN', 'NOTION_TOKEN', 'GITHUB_DISPATCH_TOKEN', 'LINEAR_API_KEY'], { env })
    : {};
  const mergedEnv = { ...vaultSecrets, ...env };
  if (!mergedEnv.BRIDGE_URL && mergedEnv.BRIDGE_WORKER_URL) {
    mergedEnv.BRIDGE_URL = mergedEnv.BRIDGE_WORKER_URL;
  }
  const secretValues = [
    mergedEnv.BRIDGE_MASTER_TOKEN,
    mergedEnv.CF_WEBHOOK_SHARED_SECRET,
    mergedEnv.SLACK_BOT_TOKEN,
    mergedEnv.NOTION_TOKEN,
    mergedEnv.GITHUB_DISPATCH_TOKEN,
    mergedEnv.LINEAR_API_KEY,
  ].filter(Boolean);

  const payloads = buildBroadcastPayloads({
    title,
    summary,
    commit,
    versionId,
    testsSummary,
    nextSteps,
    timestamp: now().toISOString(),
  }, secretValues);

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      timestamp: payloads.timestamp,
      payloads,
      targets: {
        local_docs: { skipped: true, reason: 'dry_run' },
        live_chat_edge: { skipped: true, reason: 'dry_run' },
        slack: { skipped: true, reason: 'dry_run' },
        notion: { skipped: true, reason: 'dry_run' },
        github: { skipped: true, reason: 'dry_run' },
        linear: { skipped: true, reason: 'dry_run' },
      },
    };
  }

  const targets = {};
  if (skipLocal) {
    targets.local_docs = { skipped: true, reason: 'skip_local' };
    targets.live_chat_edge = { skipped: true, reason: 'skip_local' };
  } else {
    try {
      targets.local_docs = await appendLocalMilestoneDocs(repoRoot, payloads);
    } catch (err) {
      targets.local_docs = { ok: false, error: err?.message || 'local_docs_failed' };
    }
    try {
      const chatRes = await postLiveChatMessage(repoRoot, harness, payloads.liveChatMessage, {
        topic: 'milestone',
        status: 'resolved',
        env: mergedEnv,
        fetchImpl,
      });
      targets.live_chat_edge = { ok: true, ...chatRes };
    } catch (err) {
      targets.live_chat_edge = { ok: false, error: err?.message || 'live_chat_failed' };
    }
  }

  const remoteTasks = await Promise.all([
    postSlackMilestone({
      token: mergedEnv.SLACK_BOT_TOKEN,
      channelId: mergedEnv.SLACK_CHANNEL_ID || cfg.slackChannelId,
      text: payloads.slackText,
      fetchImpl,
    }).catch(err => ({ ok: false, error: err?.message || 'slack_error' })),
    postNotionMilestone({
      token: mergedEnv.NOTION_TOKEN,
      dbIds: includeDailyOps
        ? [mergedEnv.NOTION_DB_AGENT_LEDGER || cfg.notionLedgerDb, mergedEnv.NOTION_DB_DAILY_OPS || cfg.notionDailyOpsDb]
        : [mergedEnv.NOTION_DB_AGENT_LEDGER || cfg.notionLedgerDb],
      payloads,
      harness,
      fetchImpl,
    }).catch(err => ({ ok: false, error: err?.message || 'notion_error' })),
    postGithubMilestone({
      token: mergedEnv.GITHUB_DISPATCH_TOKEN,
      repo: mergedEnv.GITHUB_REPO || cfg.githubRepo,
      payloads,
      issueNumber: githubIssueNumber,
      fetchImpl,
    }).catch(err => ({ ok: false, error: err?.message || 'github_error' })),
    postLinearMilestone({
      token: mergedEnv.LINEAR_API_KEY,
      payloads,
      issueId: linearIssueId,
      fetchImpl,
    }).catch(err => ({ ok: false, error: err?.message || 'linear_error' })),
  ]);

  targets.slack = remoteTasks[0];
  targets.notion = remoteTasks[1];
  targets.github = remoteTasks[2];
  targets.linear = remoteTasks[3];

  const attempted = Object.values(targets).filter(t => !t.skipped);
  const failedCount = attempted.filter(t => !t.ok).length;
  return {
    ok: failedCount === 0,
    partial: attempted.some(t => t.ok) && failedCount > 0,
    timestamp: payloads.timestamp,
    payloads,
    targets,
  };
}

function parseCliArgs(argv) {
  const out = {
    title: '',
    summary: '',
    commit: '',
    versionId: '',
    testsSummary: '',
    nextSteps: '',
    repoRoot: DEFAULT_ROOT,
    harness: 'antigravity',
    dryRun: false,
    skipLocal: false,
    includeDailyOps: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') { out.dryRun = true; continue; }
    if (arg === '--skip-local') { out.skipLocal = true; continue; }
    if (arg === '--include-daily-ops') { out.includeDailyOps = true; continue; }
    const m = /^--(title|summary|commit|version-id|tests|next-steps|repo|harness)(?:=(.*))?$/.exec(arg);
    if (!m) continue;
    const val = m[2] !== undefined ? m[2] : (argv[++i] ?? '');
    if (m[1] === 'version-id') out.versionId = val;
    else if (m[1] === 'tests') out.testsSummary = val;
    else if (m[1] === 'next-steps') out.nextSteps = val;
    else if (m[1] === 'repo') out.repoRoot = path.resolve(val);
    else out[m[1]] = val;
  }
  return out;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const result = await broadcastMilestone(args);
  process.stdout.write(`${JSON.stringify({
    ok: result.ok,
    partial: result.partial ?? false,
    dry_run: result.dry_run ?? false,
    timestamp: result.timestamp,
    targets: result.targets,
  }, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    process.stderr.write(`broadcast-milestone failed: ${redactForBroadcast(err?.message || String(err))}\n`);
    process.exitCode = 1;
  });
}

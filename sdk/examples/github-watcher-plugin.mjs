import { defineAgentSkill, defineBridgePlugin, defineTelegramCommand } from '../plugin-sdk.mjs';

const REPO_SLUG_RE = /^([A-Za-z0-9_.-]{1,64})\/([A-Za-z0-9_.-]{1,100})$/;

export async function fetchGitHubRepoSnapshot(repoSlug, { fetchImpl = fetch } = {}) {
  const match = REPO_SLUG_RE.exec(String(repoSlug ?? '').trim());
  if (!match) throw new Error('repo must match owner/name');
  const [, owner, repo] = match;
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'ai-agent-bridge-plugin-sdk/1.0',
    },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  const data = await res.json();
  return {
    full_name: String(data?.full_name ?? `${owner}/${repo}`),
    description: String(data?.description ?? '').slice(0, 240),
    stars: Number(data?.stargazers_count ?? 0),
    open_issues: Number(data?.open_issues_count ?? 0),
    default_branch: String(data?.default_branch ?? 'main'),
  };
}

export const githubWatcherPlugin = defineBridgePlugin({
  id: 'github-watcher',
  name: 'GitHub Repo Watcher',
  version: '1.0.0',
  description: 'Read-only $0 watcher for public GitHub repository metadata.',
  costTier: 'free',
  permissions: ['net:public'],
  commands: [
    defineTelegramCommand({
      name: 'gh_watch',
      description: 'Inspect a public GitHub repo: /gh_watch <owner/repo>',
      descriptionAr: 'فحص مستودع GitHub عام: /gh_watch <owner/repo>',
      handler: async ({ args = '', capabilities } = {}) => {
        const slug = String(args).trim().split(/\s+/)[0] || '';
        if (!slug) return 'Usage: /gh_watch <owner/repo>';
        const snap = await fetchGitHubRepoSnapshot(slug, { fetchImpl: capabilities?.http?.fetch ?? fetch });
        return `${snap.full_name} (branch: ${snap.default_branch}) — ${snap.stars} stars, ${snap.open_issues} open issues${snap.description ? `\n${snap.description}` : ''}`;
      },
    }),
  ],
  skills: [
    defineAgentSkill({
      id: 'github_repo_snapshot',
      title: 'GitHub Repository Snapshot',
      description: 'Fetches public stars, open issues, and default branch for owner/repo.',
      tags: ['github', 'repo', 'public-api'],
      handler: async ({ repo } = {}, ctx = {}) => fetchGitHubRepoSnapshot(repo, { fetchImpl: ctx?.capabilities?.http?.fetch ?? fetch }),
    }),
  ],
});

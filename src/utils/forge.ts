/**
 * Forge abstraction for pull-request creation.
 *
 * Mycelium pushes each sync/resync/overrides branch to `origin` and opens a pull
 * request for review. Historically this always used the GitHub CLI (`gh`). This
 * module adds support for self-hosted Forgejo and Gitea instances, which share a
 * REST API (`/api/v1`), without changing behaviour for GitHub remotes.
 *
 * Provider resolution (first match wins):
 *   1. `MM_PR_PROVIDER` (or `git.pr_provider` in config/config.yml):
 *      `github` | `forgejo` | `gitea` | `none`
 *   2. remote host is github.com                → `github`
 *   3. `FORGEJO_TOKEN` or `GITEA_TOKEN` is set  → `forgejo`
 *   4. otherwise                                → `github` (previous behaviour)
 */

export type PrProvider = 'github' | 'forgejo' | 'none';

export interface RemoteInfo {
  /** Hostname without port, e.g. `git.example.lan`. */
  host: string;
  /** Port from the URL, if any. For SSH remotes this is the SSH port, not the web port. */
  port?: string;
  protocol: 'http' | 'https' | 'ssh';
  owner: string;
  repo: string;
  /** Path prefix before `owner/repo`, for forges served under a sub-path (http(s) remotes only). */
  basePath: string;
}

export interface PullRequestResult {
  url: string | null;
  number: number | null;
  /** True when an open PR for this branch already existed and was reused. */
  existing: boolean;
}

type FetchLike = (input: string, init?: any) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<any>;
  text(): Promise<string>;
}>;

function stripGitSuffix(name: string): string {
  return name.replace(/\.git$/, '').replace(/\/+$/, '');
}

/**
 * Parses a git remote URL into host / owner / repo.
 *
 * Supports:
 *   https://host[:port][/sub/path]/owner/repo(.git)
 *   http://host[:port][/sub/path]/owner/repo(.git)
 *   ssh://[user@]host[:port]/owner/repo(.git)
 *   [user@]host:owner/repo(.git)          (scp-like syntax)
 *
 * Returns null for anything else (local paths, file://, malformed URLs).
 */
export function parseRemoteUrl(remoteUrl: string): RemoteInfo | null {
  const url = (remoteUrl || '').trim();
  if (!url) return null;

  // scp-like: user@host:owner/repo.git  (no scheme, colon before first slash)
  const scp = url.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    const parts = stripGitSuffix(scp[2]).split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return {
      host: scp[1],
      protocol: 'ssh',
      owner: parts[parts.length - 2],
      repo: parts[parts.length - 1],
      basePath: '',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(':', '');
  if (!['http', 'https', 'ssh', 'git+ssh', 'ssh+git'].includes(scheme)) return null;

  const parts = stripGitSuffix(decodeURIComponent(parsed.pathname)).split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const protocol: RemoteInfo['protocol'] = scheme === 'http' || scheme === 'https' ? scheme : 'ssh';

  return {
    host: parsed.hostname,
    port: parsed.port || undefined,
    protocol,
    owner: parts[parts.length - 2],
    repo: parts[parts.length - 1],
    // Sub-path only matters for the web/API base, which SSH remotes don't carry.
    basePath: protocol === 'ssh' ? '' : (parts.length > 2 ? '/' + parts.slice(0, -2).join('/') : ''),
  };
}

/**
 * Decides which forge handles pull-request creation for a remote.
 */
export function resolvePrProvider(remote: RemoteInfo | null, env: NodeJS.ProcessEnv = process.env): PrProvider {
  const explicit = (env.MM_PR_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'github') return 'github';
  if (explicit === 'forgejo' || explicit === 'gitea') return 'forgejo';
  if (explicit === 'none' || explicit === 'off' || explicit === 'false') return 'none';

  if (remote && /(^|\.)github\.com$/i.test(remote.host)) return 'github';
  if (env.FORGEJO_TOKEN || env.GITEA_TOKEN) return 'forgejo';
  return 'github';
}

/**
 * Returns the Forgejo/Gitea REST base, e.g. `https://git.example.lan/api/v1`.
 *
 * `MM_FORGE_API_URL` wins. Otherwise it is derived from an http(s) remote. SSH remotes
 * cannot reveal the web scheme or port, so they require `MM_FORGE_API_URL`.
 */
export function resolveForgeApiBase(remote: RemoteInfo | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = (env.MM_FORGE_API_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  if (!remote || remote.protocol === 'ssh') return null;
  const port = remote.port ? `:${remote.port}` : '';
  return `${remote.protocol}://${remote.host}${port}${remote.basePath}/api/v1`;
}

function forgeToken(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.FORGEJO_TOKEN || env.GITEA_TOKEN || null;
}

/** Removes any occurrence of the token from text before it is logged or thrown. */
function redact(text: string, token: string): string {
  return token ? text.split(token).join('***') : text;
}

/**
 * Creates (or reuses) a pull request on a Forgejo or Gitea instance.
 *
 * The base branch defaults to the repository's default branch, mirroring `gh pr create`.
 * If an open PR for `head` already exists it is returned instead of failing.
 */
export async function createForgejoPullRequest(opts: {
  apiBase: string;
  owner: string;
  repo: string;
  head: string;
  title: string;
  body: string;
  token: string;
  base?: string;
  fetchImpl?: FetchLike;
}): Promise<PullRequestResult> {
  const doFetch: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const repoUrl = `${opts.apiBase}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}`;
  const headers = {
    Authorization: `token ${opts.token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  const fail = async (stage: string, res: { status: number; text(): Promise<string> }) => {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 300);
    } catch {
      // ignore
    }
    throw new Error(redact(`Forgejo API ${stage} failed: HTTP ${res.status}${detail ? ` ${detail}` : ''}`, opts.token));
  };

  let base = opts.base;
  if (!base) {
    const repoRes = await doFetch(repoUrl, { method: 'GET', headers });
    if (!repoRes.ok) await fail('repository lookup', repoRes);
    base = (await repoRes.json())?.default_branch || 'main';
  }

  const prRes = await doFetch(`${repoUrl}/pulls`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ head: opts.head, base, title: opts.title, body: opts.body }),
  });

  if (prRes.ok) {
    const pr = await prRes.json();
    return { url: pr?.html_url ?? null, number: pr?.number ?? null, existing: false };
  }

  // 409 Conflict: an open PR for this head already exists — reuse it.
  if (prRes.status === 409) {
    const listRes = await doFetch(`${repoUrl}/pulls?state=open&limit=50`, { method: 'GET', headers });
    if (listRes.ok) {
      const open: any[] = (await listRes.json()) || [];
      const match = open.find(p => p?.head?.ref === opts.head || p?.head?.label === opts.head);
      if (match) return { url: match.html_url ?? null, number: match.number ?? null, existing: true };
    }
  }
  await fail('pull request creation', prRes);
  throw new Error('unreachable');
}

/**
 * Public entry used by git.ts: opens a PR on a Forgejo/Gitea forge for an already-pushed branch.
 */
export async function openForgePullRequest(params: {
  remoteUrl: string;
  branchName: string;
  title: string;
  body: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
}): Promise<PullRequestResult> {
  const env = params.env ?? process.env;
  const remote = parseRemoteUrl(params.remoteUrl);
  if (!remote) throw new Error('Cannot parse the origin remote URL to determine owner/repo.');
  const apiBase = resolveForgeApiBase(remote, env);
  if (!apiBase) {
    throw new Error('Cannot derive the Forgejo API URL from an SSH remote. Set MM_FORGE_API_URL (e.g. https://git.example.lan/api/v1).');
  }
  const token = forgeToken(env);
  if (!token) throw new Error('No Forgejo/Gitea token found. Set FORGEJO_TOKEN (or GITEA_TOKEN) in .env.');
  return createForgejoPullRequest({
    apiBase,
    owner: remote.owner,
    repo: remote.repo,
    head: params.branchName,
    title: params.title,
    body: params.body,
    token,
    base: env.MM_PR_BASE_BRANCH || undefined,
    fetchImpl: params.fetchImpl,
  });
}

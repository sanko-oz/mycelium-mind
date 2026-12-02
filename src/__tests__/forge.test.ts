import { describe, it, expect, vi } from 'vitest';
import {
  parseRemoteUrl,
  resolvePrProvider,
  resolveForgeApiBase,
  createForgejoPullRequest,
  openForgePullRequest,
} from '../utils/forge.js';

function jsonResponse(status: number, body: any) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

describe('forge: parseRemoteUrl', () => {
  it('parses https remotes with and without .git', () => {
    expect(parseRemoteUrl('https://github.com/pkcpkc/mycelium-mind.git')).toEqual({
      host: 'github.com', port: undefined, protocol: 'https', owner: 'pkcpkc', repo: 'mycelium-mind', basePath: '',
    });
    expect(parseRemoteUrl('https://git.example.lan/me/vault')?.repo).toBe('vault');
  });

  it('keeps http port and sub-path for self-hosted forges', () => {
    expect(parseRemoteUrl('http://192.168.1.44:3000/mycelium/vault.git')).toEqual({
      host: '192.168.1.44', port: '3000', protocol: 'http', owner: 'mycelium', repo: 'vault', basePath: '',
    });
    expect(parseRemoteUrl('https://example.org/forgejo/me/vault.git')?.basePath).toBe('/forgejo');
  });

  it('parses ssh:// and scp-like remotes', () => {
    expect(parseRemoteUrl('ssh://git@192.168.1.44:2222/mycelium/vault.git')).toEqual({
      host: '192.168.1.44', port: '2222', protocol: 'ssh', owner: 'mycelium', repo: 'vault', basePath: '',
    });
    expect(parseRemoteUrl('git@codeberg.org:me/vault.git')).toEqual({
      host: 'codeberg.org', protocol: 'ssh', owner: 'me', repo: 'vault', basePath: '',
    });
  });

  it('returns null for local paths and garbage', () => {
    expect(parseRemoteUrl('')).toBeNull();
    expect(parseRemoteUrl('/srv/git/vault.git')).toBeNull();
    expect(parseRemoteUrl('file:///srv/git/vault.git')).toBeNull();
    expect(parseRemoteUrl('https://example.org/only-one-segment')).toBeNull();
  });
});

describe('forge: resolvePrProvider', () => {
  const gh = parseRemoteUrl('https://github.com/a/b.git');
  const fj = parseRemoteUrl('http://192.168.1.44:3000/a/b.git');

  it('keeps GitHub behaviour by default', () => {
    expect(resolvePrProvider(gh, {})).toBe('github');
    expect(resolvePrProvider(fj, {})).toBe('github');
    expect(resolvePrProvider(null, {})).toBe('github');
  });

  it('picks forgejo for non-GitHub remotes when a token is present', () => {
    expect(resolvePrProvider(fj, { FORGEJO_TOKEN: 't' })).toBe('forgejo');
    expect(resolvePrProvider(fj, { GITEA_TOKEN: 't' })).toBe('forgejo');
  });

  it('never routes github.com remotes to the Forgejo API just because a token exists', () => {
    expect(resolvePrProvider(gh, { FORGEJO_TOKEN: 't' })).toBe('github');
  });

  it('honours an explicit MM_PR_PROVIDER', () => {
    expect(resolvePrProvider(gh, { MM_PR_PROVIDER: 'forgejo' })).toBe('forgejo');
    expect(resolvePrProvider(fj, { MM_PR_PROVIDER: 'gitea' })).toBe('forgejo');
    expect(resolvePrProvider(fj, { MM_PR_PROVIDER: 'none', FORGEJO_TOKEN: 't' })).toBe('none');
    expect(resolvePrProvider(fj, { MM_PR_PROVIDER: 'GitHub' })).toBe('github');
  });
});

describe('forge: resolveForgeApiBase', () => {
  it('derives the API base from http(s) remotes', () => {
    expect(resolveForgeApiBase(parseRemoteUrl('http://192.168.1.44:3000/a/b.git'), {})).toBe('http://192.168.1.44:3000/api/v1');
    expect(resolveForgeApiBase(parseRemoteUrl('https://example.org/forgejo/a/b.git'), {})).toBe('https://example.org/forgejo/api/v1');
  });

  it('requires an explicit URL for ssh remotes and strips trailing slashes', () => {
    expect(resolveForgeApiBase(parseRemoteUrl('git@host:a/b.git'), {})).toBeNull();
    expect(resolveForgeApiBase(parseRemoteUrl('git@host:a/b.git'), { MM_FORGE_API_URL: 'http://host:3000/api/v1/' })).toBe('http://host:3000/api/v1');
  });
});

describe('forge: createForgejoPullRequest', () => {
  const base = { apiBase: 'http://forge/api/v1', owner: 'me', repo: 'vault', head: 'sync-1', title: 'T', body: 'B', token: 'SECRET-TOKEN' };

  it('looks up the default branch, then opens the PR with token auth', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { default_branch: 'main' }))
      .mockResolvedValueOnce(jsonResponse(201, { html_url: 'http://forge/me/vault/pulls/7', number: 7 }));

    const res = await createForgejoPullRequest({ ...base, fetchImpl });

    expect(res).toEqual({ url: 'http://forge/me/vault/pulls/7', number: 7, existing: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toBe('http://forge/api/v1/repos/me/vault');
    const [url, init] = fetchImpl.mock.calls[1];
    expect(url).toBe('http://forge/api/v1/repos/me/vault/pulls');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('token SECRET-TOKEN');
    expect(JSON.parse(init.body)).toEqual({ head: 'sync-1', base: 'main', title: 'T', body: 'B' });
  });

  it('skips the lookup when a base branch is given', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(201, { html_url: 'u', number: 1 }));
    await createForgejoPullRequest({ ...base, base: 'develop', fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).base).toBe('develop');
  });

  it('reuses an already-open PR on 409 Conflict', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(409, { message: 'pull request already exists' }))
      .mockResolvedValueOnce(jsonResponse(200, [
        { head: { ref: 'other' }, html_url: 'x', number: 1 },
        { head: { ref: 'sync-1' }, html_url: 'http://forge/me/vault/pulls/3', number: 3 },
      ]));
    const res = await createForgejoPullRequest({ ...base, base: 'main', fetchImpl });
    expect(res).toEqual({ url: 'http://forge/me/vault/pulls/3', number: 3, existing: true });
  });

  it('never leaks the token in error messages', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(401, 'bad token SECRET-TOKEN'));
    await expect(createForgejoPullRequest({ ...base, base: 'main', fetchImpl })).rejects.toThrow(/HTTP 401/);
    const fetchImpl2 = vi.fn().mockResolvedValueOnce(jsonResponse(401, 'bad token SECRET-TOKEN'));
    await createForgejoPullRequest({ ...base, base: 'main', fetchImpl: fetchImpl2 }).catch(e => {
      expect(String(e.message)).not.toContain('SECRET-TOKEN');
      expect(String(e.message)).toContain('***');
    });
  });
});

describe('forge: openForgePullRequest', () => {
  it('derives everything from the remote URL and env', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { default_branch: 'main' }))
      .mockResolvedValueOnce(jsonResponse(201, { html_url: 'u', number: 2 }));
    const res = await openForgePullRequest({
      remoteUrl: 'http://192.168.1.44:3000/mycelium/vault.git',
      branchName: 'sync-2',
      title: 'T',
      body: 'B',
      env: { FORGEJO_TOKEN: 'tok' },
      fetchImpl,
    });
    expect(res.number).toBe(2);
    expect(fetchImpl.mock.calls[1][0]).toBe('http://192.168.1.44:3000/api/v1/repos/mycelium/vault/pulls');
  });

  it('explains missing configuration instead of failing silently', async () => {
    await expect(openForgePullRequest({ remoteUrl: 'git@host:a/b.git', branchName: 'x', title: 't', body: 'b', env: { FORGEJO_TOKEN: 't' } }))
      .rejects.toThrow(/MM_FORGE_API_URL/);
    await expect(openForgePullRequest({ remoteUrl: 'http://host/a/b.git', branchName: 'x', title: 't', body: 'b', env: {} }))
      .rejects.toThrow(/FORGEJO_TOKEN/);
    await expect(openForgePullRequest({ remoteUrl: '/local/path', branchName: 'x', title: 't', body: 'b', env: { FORGEJO_TOKEN: 't' } }))
      .rejects.toThrow(/Cannot parse/);
  });
});

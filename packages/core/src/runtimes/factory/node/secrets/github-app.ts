/**
 * Sentinel's GitHub App tokens (SEC-54): an RS256 app JWT buys an installation token narrowed to one
 * repo (or, to read, to one org's selected repos) and the permissions of the call. Tokens stay in
 * memory and are never logged.
 */
import { sign } from 'node:crypto';
import { err, ok } from '@emdash/shared';
import type { GitHubAppTokenMinter, SecretStore } from '../../api/ports';

const API = 'https://api.github.com';
const REFRESH_EARLY_MS = 5 * 60_000;
const REPO = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
/** Every selected repo of one org: what the monitor lists, searches and polls. Read only. */
const ORG = /^([A-Za-z0-9][A-Za-z0-9_-]*)\/\*$/;

export interface GitHubAppTokenMinterOptions {
  secrets: SecretStore;
  /** The Sentinel App's id or client id. */
  appId: string | undefined;
  fetch?: typeof fetch;
  now?: () => number;
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function createGitHubAppTokenMinter({
  secrets,
  appId,
  fetch: request = fetch,
  now = Date.now,
}: GitHubAppTokenMinterOptions): GitHubAppTokenMinter {
  const cache = new Map<string, { token: string; expiresAt: number }>();

  function appJwt(key: string): string {
    const seconds = Math.floor(now() / 1000);
    // Backdated a minute for clock drift; GitHub allows at most 10 minutes.
    const claims = { iss: appId, iat: seconds - 60, exp: seconds + 540 };
    const data = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url(claims)}`;
    return `${data}.${sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
  }

  async function call(path: string, jwt: string, body?: object) {
    const response = await request(`${API}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${jwt}`,
        'user-agent': 'ninebrains-sentinel',
        'x-github-api-version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return ok((await response.json()) as Record<string, unknown>);
    // A secondary rate limit answers 403 with `retry-after` while requests remain.
    const throttled =
      response.status === 429 ||
      response.headers.has('retry-after') ||
      response.headers.get('x-ratelimit-remaining') === '0';
    return err(throttled || response.status >= 500 ? ('network' as const) : ('auth' as const));
  }

  return {
    async mint(repo, permissions) {
      const wanted = Object.entries(permissions)
        .filter(([, level]) => level !== undefined)
        .sort(([a], [b]) => a.localeCompare(b));
      const org = ORG.exec(repo)?.[1];
      const readOnly = wanted.every(([, level]) => level === 'read');
      // An empty list would get every permission the App has.
      if (!appId || wanted.length === 0) return err('auth');
      if (org ? !readOnly : !REPO.test(repo)) return err('auth');

      const cacheKey = JSON.stringify([repo, wanted]);
      const cached = cache.get(cacheKey);
      if (cached && now() < cached.expiresAt - REFRESH_EARLY_MS) return ok(cached);

      const key = await secrets.get('github-sentinel-app.pem');
      if (!key.success) return err('auth');
      let jwt: string;
      try {
        jwt = appJwt(key.data);
      } catch {
        return err('auth'); // not a usable private key
      }

      try {
        const installation = await call(
          org ? `/orgs/${org}/installation` : `/repos/${repo}/installation`,
          jwt
        );
        if (!installation.success) return installation;
        const id = Number(installation.data['id']);
        const minted = await call(`/app/installations/${id}/access_tokens`, jwt, {
          ...(!org && { repositories: [repo.split('/')[1]] }),
          permissions: Object.fromEntries(wanted),
        });
        if (!minted.success) return minted;
        const token = minted.data['token'];
        const expiresAt = Date.parse(String(minted.data['expires_at']));
        if (typeof token !== 'string' || Number.isNaN(expiresAt)) return err('auth');
        // A write token is for the one request its caller is about to make: never reused.
        if (readOnly) cache.set(cacheKey, { token, expiresAt });
        return ok({ token, expiresAt });
      } catch {
        return err('network');
      }
    },
  };
}

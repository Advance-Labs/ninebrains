import { createVerify, generateKeyPairSync } from 'node:crypto';
import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import { createFakeSecretStore } from '../../api/fakes/ports';
import { createGitHubAppTokenMinter } from './github-app';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const HOUR = 3_600_000;

async function setup(
  options: { status?: number; headers?: Record<string, string>; appId?: string } = {}
) {
  let now = 1_800_000_000_000;
  let minted = 0;
  const secrets = createFakeSecretStore();
  await secrets.set('github-sentinel-app.pem', privateKey);
  const fetch = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    if (options.status) {
      return new Response('{}', { status: options.status, headers: options.headers });
    }
    if (String(url).endsWith('/installation')) return Response.json({ id: 42 });
    return Response.json(
      { token: `fixture-${++minted}`, expires_at: new Date(now + HOUR).toISOString() },
      { status: 201 }
    );
  });
  const minter = createGitHubAppTokenMinter({
    secrets,
    appId: 'appId' in options ? options.appId : '1234',
    fetch,
    now: () => now,
  });
  return { minter, fetch, secrets, advance: (ms: number) => (now += ms) };
}

const bodyOf = (init?: RequestInit) => JSON.parse(String(init?.body));
const headersOf = (init?: RequestInit) => init?.headers as Record<string, string>;

describe('GitHub App token minter', () => {
  it('signs an RS256 JWT and asks for one repo and only the given permissions', async () => {
    const { minter, fetch } = await setup();
    const result = await minter.mint('acme/widgets', { issues: 'read' });
    expect(result).toEqual(ok({ token: 'fixture-1', expiresAt: 1_800_000_000_000 + HOUR }));

    const [lookup, mint] = fetch.mock.calls;
    expect(lookup![0]).toBe('https://api.github.com/repos/acme/widgets/installation');
    expect(mint![0]).toBe('https://api.github.com/app/installations/42/access_tokens');
    expect(bodyOf(mint![1])).toEqual({
      repositories: ['widgets'],
      permissions: { issues: 'read' },
    });
    expect(mint![1]?.redirect).toBe('error');

    const jwt = headersOf(mint![1])['authorization']!.replace('Bearer ', '');
    const [header, payload, signature] = jwt.split('.') as [string, string, string];
    const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decode(payload)).toEqual({ iss: '1234', iat: 1_799_999_940, exp: 1_800_000_540 });
    const verifier = createVerify('RSA-SHA256').update(`${header}.${payload}`);
    expect(verifier.verify(publicKey, signature, 'base64url')).toBe(true);
  });

  it('caches per repo and permissions until 5 minutes before expiry', async () => {
    const { minter, advance } = await setup();
    const token = async (repo: string, permissions: Parameters<typeof minter.mint>[1]) => {
      const result = await minter.mint(repo, permissions);
      return result.success ? result.data.token : result.error;
    };
    expect(await token('acme/widgets', { issues: 'read', checks: 'read' })).toBe('fixture-1');
    expect(await token('acme/widgets', { checks: 'read', issues: 'read' })).toBe('fixture-1');
    expect(await token('acme/gadgets', { issues: 'read', checks: 'read' })).toBe('fixture-2');
    expect(await token('acme/widgets', { issues: 'read' })).toBe('fixture-3');
    advance(HOUR - 5 * 60_000 - 1);
    expect(await token('acme/widgets', { issues: 'read' })).toBe('fixture-3');
    advance(1);
    expect(await token('acme/widgets', { issues: 'read' })).toBe('fixture-4');
  });

  it('never reuses a write token', async () => {
    const { minter } = await setup();
    const first = await minter.mint('acme/widgets', { issues: 'write' });
    const second = await minter.mint('acme/widgets', { issues: 'write' });
    expect(first).not.toEqual(second);
  });

  it('covers every selected repo of an org, to read only', async () => {
    const { minter, fetch } = await setup();
    const result = await minter.mint('acme/*', { issues: 'read' });
    expect(result.success).toBe(true);
    const [lookup, mint] = fetch.mock.calls;
    expect(lookup![0]).toBe('https://api.github.com/orgs/acme/installation');
    expect(bodyOf(mint![1])).toEqual({ permissions: { issues: 'read' } });
  });

  it.each([
    ['a write to a whole org', 'acme/*', { issues: 'write' as const }],
    ['a partial repo pattern', 'acme/w*', { issues: 'read' as const }],
    ['no permissions (GitHub would grant all of them)', 'acme/widgets', {}],
    ['undefined permissions only', 'acme/widgets', { issues: undefined }],
    ['no owner', 'widgets', { issues: 'read' as const }],
    ['a path', 'acme/../x', { issues: 'read' as const }],
    ['dot dot', 'acme/..', { issues: 'read' as const }],
    ['a query', 'acme/widgets?x=1', { issues: 'read' as const }],
  ])('refuses %s without calling GitHub', async (_label, repo, permissions) => {
    const { minter, fetch } = await setup();
    expect(await minter.mint(repo, permissions)).toEqual(err('auth'));
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'auth'],
    [404, 'auth'],
    [422, 'auth'],
    [429, 'network'],
    [502, 'network'],
  ] as const)('maps HTTP %i to %s', async (status, expected) => {
    const { minter } = await setup({ status });
    expect(await minter.mint('acme/widgets', { issues: 'read' })).toEqual(err(expected));
  });

  it.each([
    ['a plain 403', {}, 'auth'],
    ['a secondary rate limit', { 'retry-after': '60', 'x-ratelimit-remaining': '12' }, 'network'],
    ['a spent primary limit', { 'x-ratelimit-remaining': '0' }, 'network'],
  ] as const)('maps HTTP 403 with %s', async (_label, headers, expected) => {
    const { minter } = await setup({ status: 403, headers });
    expect(await minter.mint('acme/widgets', { issues: 'read' })).toEqual(err(expected));
  });

  it('fails as auth without a key, a usable key or an app id', async () => {
    const noId = await setup({ appId: undefined });
    expect(await noId.minter.mint('acme/widgets', { issues: 'read' })).toEqual(err('auth'));
    const bad = await setup();
    await bad.secrets.set('github-sentinel-app.pem', 'not a key');
    expect(await bad.minter.mint('acme/widgets', { issues: 'read' })).toEqual(err('auth'));
    expect(bad.fetch).not.toHaveBeenCalled();
  });
});

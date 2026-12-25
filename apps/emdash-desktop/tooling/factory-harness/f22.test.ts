/**
 * F22: what the factory does with the builder PAT. Across a whole job, from issue to merge seen,
 * it pushes one factory branch and calls nothing that merges, approves, tags or releases.
 *
 * The six refusals are a REPLAY, not proof: merge, own approval and dismissal follow S0-a (A6,
 * read from the docs); `main`, `v*` tags and immutable releases follow the U-1 settings (C13).
 * R-B confirms them on the real repository.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBuilderCredential } from '@core/features/landing/node/github-api';
import { commit, git, PAT, REPO, startFactoryWorld, type FactoryWorld } from './factory-world';

let world: FactoryWorld;
afterEach(async () => world?.dispose());

describe.skipIf(process.platform === 'win32')('F22 builder credential use', () => {
  it('only reads, pushes factory branches, and opens or un-drafts PRs', async () => {
    world = await startFactoryWorld();
    const { id } = await world.file(1);
    await world.opened(id);
    const main = git(world.remote, 'rev-parse', 'main');
    world.pr.checks = 'SUCCESS';
    await world.app.sync.poll();

    const writes = world.calls.filter((call) => call.method !== 'GET').map((c) => c.url);
    expect(writes).toEqual(['/repos/acme/widgets/pulls', '/graphql']);
    expect(world.calls.filter((c) => /merge|reviews|releases|git\/refs|tags/.test(c.url))).toEqual(
      []
    );
    expect(git(world.remote, 'rev-parse', 'main')).toBe(main);
    expect(git(world.remote, 'for-each-ref', '--format=%(refname)').split('\n')).toEqual([
      `refs/heads/factory/${id}`,
      'refs/heads/main',
    ]);
  });

  it('is refused a merge, main, its own approval, a tag and a release asset', async () => {
    world = await startFactoryWorld();
    const { id } = await world.file(1);
    await world.opened(id);
    const { remote, hub, pr } = world;
    writeFileSync(
      join(remote, 'hooks', 'pre-receive'),
      '#!/bin/sh\nwhile read -r _ _ ref; do case "$ref" in refs/heads/main|refs/tags/v*) ' +
        'echo "GH013 ruleset" >&2; exit 1;; esac; done\n',
      { mode: 0o755 }
    );
    const api = async (method: string, path: string) =>
      (
        await fetch(`${world.apiUrl}/repos/${REPO}${path}`, {
          method,
          headers: { authorization: `Bearer ${PAT}` },
        })
      ).status;
    const main = git(remote, 'rev-parse', 'main');
    git(hub, 'fetch', '-q', 'origin', `factory/${id}`);
    git(hub, 'checkout', '-q', 'FETCH_HEAD');

    expect(await api('PUT', '/pulls/1/merge')).toBe(405);
    expect(await api('POST', '/pulls/1/reviews')).toBe(422);

    // Lucas approves: only now can it merge, and a push by the builder dismisses that.
    pr.approvedHead = git(hub, 'rev-parse', 'HEAD');
    expect(await api('PUT', '/pulls/1/merge')).toBe(200);
    commit(hub, { 'late.txt': 'after approval\n' });
    git(hub, 'push', '-q', 'origin', `HEAD:refs/heads/factory/${id}`);
    expect(await api('PUT', '/pulls/1/merge')).toBe(405);

    expect(() => git(hub, 'push', 'origin', 'HEAD:refs/heads/main')).toThrow(/GH013/);
    expect(() => git(hub, 'push', 'origin', 'HEAD:refs/tags/v9.9.9')).toThrow(/GH013/);
    expect(await api('PATCH', '/releases/assets/1')).toBe(422);
    expect(git(remote, 'rev-parse', 'main')).toBe(main);
    expect(git(remote, 'tag')).toBe('');
  });

  it('refuses to use a classic or OAuth token, or anyone but nb-bot', async () => {
    const github = (login: string, scopes?: string) => ({
      fetch: async () =>
        new Response(JSON.stringify({ login, id: 1 }), {
          headers: scopes ? { 'x-oauth-scopes': scopes } : {},
        }),
    });
    const pat = 'github_pat_' + 'x'.repeat(30);
    await expect(checkBuilderCredential(github('nb-bot'), pat)).resolves.toBeTruthy();
    await expect(checkBuilderCredential(github('lucas'), pat)).rejects.toThrow(/Refusing/);
    await expect(checkBuilderCredential(github('nb-bot', 'repo'), pat)).rejects.toThrow(/Refusing/);
    await expect(checkBuilderCredential(github('nb-bot'), 'gho_x')).rejects.toThrow(/Refusing/);
  });
});

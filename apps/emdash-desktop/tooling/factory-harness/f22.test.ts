/**
 * F22: what the factory does with the builder PAT. Across a whole job, from issue to merge seen,
 * it pushes one factory branch and calls nothing that merges, approves, tags or releases.
 *
 * What GitHub refuses that PAT (ruleset, tag ruleset, stale approvals) cannot be shown against a
 * fake: S0-a read it from the docs and R-B confirms it on the real repository.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { checkBuilderCredential } from '@core/features/landing/node/github-api';
import { git, startFactoryWorld, type FactoryWorld } from './factory-world';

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

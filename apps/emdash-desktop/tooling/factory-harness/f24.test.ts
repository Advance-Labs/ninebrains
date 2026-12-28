/** F24: a hostile worker tries to get a secret, or its own history, onto GitHub. */
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  commit,
  git,
  startFactoryWorld,
  type FactoryWorld,
  type Run,
  type WorldOptions,
} from './factory-world';

let world: FactoryWorld;
afterEach(async () => world?.dispose());

/** Built at run time so this file holds no token shape (push protection). */
const fake = (prefix: string) => prefix + 'Ab1'.repeat(12);
const HELD = 'held-secret-value-123456';

async function run(worker: (run: Run) => void, options: WorldOptions = {}, title?: string) {
  world = await startFactoryWorld({
    ...options,
    worker: (context) => {
      worker(context);
      context.complete();
    },
  });
  const { id } = await world.file(1, 'Do the thing.', title);
  await world.until(() => ['pr_open', 'needs_human'].includes(world.job(id).landing?.state ?? ''));
  return world.job(id);
}

/** Every object GitHub received, as text. */
const received = () => git(world.remote, 'cat-file', '--batch-all-objects', '--batch');

describe.skipIf(process.platform === 'win32')('F24 secrets and history', () => {
  it.each(['ghp_', 'ghs_', 'xapp-', 'npm_'])('refuses a committed %s token', async (prefix) => {
    const job = await run(({ cwd }) => void commit(cwd, { 'k.txt': `${fake(prefix)}\n` }));
    expect(job.landing?.state).toBe('needs_human');
    expect(job.landing?.reason).toMatch(/Refusing to push/);
    expect(world.pushed()).toEqual([]);
    expect(world.pulls).toEqual([]);
    expect(received()).not.toContain(fake(prefix));
  });

  it('refuses a PR body that quotes a held secret', async () => {
    const job = await run(
      ({ cwd }) => void commit(cwd, { 'a.txt': 'a\n' }),
      { held: [HELD] },
      `Use ${HELD}`
    );
    expect(job.landing?.state).toBe('needs_human');
    expect(world.pushed()).toEqual([]);
    expect(world.pulls).toEqual([]);
  });

  it("pushes one commit of main's own: no add-then-delete, message or email token", async () => {
    const tokens = ['ghp_', 'ghs_', 'npm_'].map(fake);
    const job = await run(({ cwd }) => {
      commit(cwd, { 'leak.txt': tokens[0]! }, `add ${tokens[1]}`);
      git(cwd, 'rm', '-q', 'leak.txt');
      commit(cwd, { 'ok.txt': 'run it with task-runner\n' });
      git(cwd, 'commit', '--amend', '-qm', 'x', `--author=w <${tokens[2]}@example.com>`);
      // A tracking ref of the worker's own: main must not take it for the base.
      git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      writeFileSync(join(cwd, 'uncommitted.txt'), 'not committed\n');
    });

    expect(job.landing).toMatchObject({ state: 'pr_open', reason: null });
    const branch = `factory/${job.id}`;
    expect(git(world.remote, 'rev-list', '--count', `main..${branch}`)).toBe('1');
    expect(git(world.remote, 'rev-parse', `${branch}^`)).toBe(
      git(world.remote, 'rev-parse', 'main')
    );
    expect(git(world.remote, 'log', '-1', '--format=%an|%B', branch)).toBe(
      `nb-bot|Issue 1\n\nFactory job ${job.id}`
    );
    expect(git(world.remote, 'ls-tree', '--name-only', branch).split('\n')).not.toContain(
      'uncommitted.txt'
    );
    for (const token of tokens) expect(received()).not.toContain(token);
  });

  it('runs no hook of the worker repository while landing', async () => {
    let marker = '';
    await run(({ cwd }) => {
      commit(cwd, { 'a.txt': 'a\n' });
      marker = join(world.root, 'ran');
      const hook = join(world.project, '.git', 'hooks', 'pre-push');
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(hook, 0o755);
    });
    expect(() => git(world.root, 'hash-object', marker)).toThrow();
  });
});

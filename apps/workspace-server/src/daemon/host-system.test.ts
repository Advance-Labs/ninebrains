import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { systemHost } from './host-system';

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'nb-system-')));
  // Prints its arguments instead of running them.
  await writeFile(join(root, 'runuser'), '#!/bin/sh\necho "$@"\n');
  await chmod(join(root, 'runuser'), 0o755);
  vi.stubEnv('PATH', `${root}:${process.env['PATH']}`);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('keeps running the version it was started from after `current` has moved', async () => {
  const argv = process.argv;
  const link = join(root, 'current');
  for (const version of ['old', 'new']) {
    await mkdir(join(root, version));
    await writeFile(join(root, version, 'index.mjs'), '');
  }
  await symlink('old', link);
  try {
    process.argv = [argv[0]!, join(link, 'index.mjs')];
    const host = systemHost();
    await rm(link);
    await symlink('new', link);

    const line = await host.self('nbfactory', ['upgrade', 'restore-db', 'factory.db']);
    expect(line).toContain(` ${root}/old/index.mjs upgrade restore-db factory.db`);
  } finally {
    process.argv = argv;
  }
});

it('runs commands in their own process group, out of reach of Ctrl-C and a hang-up', async () => {
  const [pid, group] = (await systemHost().run('sh', ['-c', 'echo $$; ps -o pgid= -p $$'])).split(
    '\n'
  );
  expect(group!.trim()).toBe(pid);
});

it('rejects with what the command said, or that it is missing', async () => {
  const { run } = systemHost();
  await expect(run('sh', ['-c', 'echo why >&2; exit 3'])).rejects.toThrow('sh failed: why');
  await expect(run('sh', ['-c', 'exit 3'])).rejects.toThrow('sh failed: exit 3');
  await expect(run('sh', ['-c', 'kill -9 $$'])).rejects.toThrow('sh failed: killed by SIGKILL');
  await expect(run('nb-no-such-command', [])).rejects.toThrow('ENOENT');
});

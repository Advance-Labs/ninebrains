import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@emdash/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileSecretStore } from './store';

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nb-secrets-'));
  dir = join(root, 'secrets');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const name = 'slack-bot-token';
const value = 'fixture-secret-value';
async function seed(fileMode = 0o600, dirMode = 0o700) {
  await mkdir(dir);
  await writeFile(join(dir, name), `${value}\n`);
  await chmod(join(dir, name), fileMode);
  await chmod(dir, dirMode);
}

describe('file secret store', () => {
  it('writes a 0600 file in a 0700 dir and reads it back', async () => {
    const store = createFileSecretStore({ dir });
    expect(await store.set(name, value)).toEqual(ok());
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600);
    expect(await store.get(name)).toEqual(ok(value));
  });

  it('reports a missing dir or file', async () => {
    const store = createFileSecretStore({ dir });
    expect(await store.get(name)).toEqual(err('missing'));
    await mkdir(dir, { mode: 0o700 });
    expect(await store.get(name)).toEqual(err('missing'));
  });

  it.each([
    ['a 0644 file', 0o644, 0o700],
    ['a group-readable file', 0o640, 0o700],
    ['an executable file', 0o700, 0o700],
    ['a 0755 dir', 0o600, 0o755],
  ])('refuses %s', async (_label, fileMode, dirMode) => {
    await seed(fileMode, dirMode);
    expect(await createFileSecretStore({ dir }).get(name)).toEqual(err('unsafe_permissions'));
  });

  it('refuses a dir or file owned by another uid, on read and write', async () => {
    await seed();
    const other = createFileSecretStore({ dir, uid: process.getuid!() + 1 });
    expect(await other.get(name)).toEqual(err('unsafe_permissions'));
    expect(await other.set(name, value)).toEqual(err('unsafe_permissions'));
  });

  it('refuses a symlinked file', async () => {
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(root, 'elsewhere'), value, { mode: 0o600 });
    await symlink(join(root, 'elsewhere'), join(dir, name));
    expect(await createFileSecretStore({ dir }).get(name)).toEqual(err('unsafe_permissions'));
  });

  it('refuses a relative dir', async () => {
    const store = createFileSecretStore({ dir: 'secrets' });
    expect(await store.get(name)).toEqual(err('unsafe_permissions'));
    expect(await store.set(name, value)).toEqual(err('unsafe_permissions'));
  });

  it('reads the systemd credentials directory first, then the dir', async () => {
    await seed();
    const credentials = join(root, 'credentials');
    await mkdir(credentials);
    await writeFile(join(credentials, name), 'from-systemd', { mode: 0o400 });
    const store = createFileSecretStore({ dir, credentialsDirectory: credentials });
    expect(await store.get(name)).toEqual(ok('from-systemd'));
    expect(await store.get('dead-man-url')).toEqual(err('missing'));
  });
});

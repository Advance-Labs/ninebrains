import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteCatalogStore } from '@emdash/core/runtimes/catalog/node';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run as backupCommand } from '../commands/backup';
import { run as restoreCommand } from '../commands/restore';
import { loadWorkspaceServerConfig } from '../config';
import { workspaceServerRuntimePaths } from '../runtime/paths';
import { backupCatalog, newestCatalogBackup, restoreCatalog } from './catalog-backup';

let root: string;
let socketPath: string;
let databasePath: string;
let target: string;
let server: Server | undefined;

beforeEach(async () => {
  // Short prefix: unix socket paths are limited to ~100 bytes.
  root = await mkdtemp(join(tmpdir(), 'cb-'));
  socketPath = join(root, 'run', 'w.sock');
  databasePath = workspaceServerRuntimePaths(socketPath).catalogDatabase;
  target = join(root, 'shared');
  await mkdir(join(root, 'run'), { recursive: true });
  await mkdir(join(root, 'state'), { recursive: true });
  await mkdir(target);
  openSqliteCatalogStore(databasePath).close();
});

afterEach(async () => {
  server?.close();
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

function hostId(path: string): string {
  const database = new Database(path, { readonly: true });
  try {
    return database.prepare('select host_id from catalog_identity').pluck().get() as string;
  } finally {
    database.close();
  }
}

function setHostId(path: string, id: string): void {
  const database = new Database(path);
  database.prepare('update catalog_identity set host_id = ?').run(id);
  database.close();
}

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 4));

describe('catalog backup', () => {
  it('round-trips through the shared folder', async () => {
    const original = hostId(databasePath);
    const file = await backupCatalog({ databasePath, targetDir: target, keep: 14 });
    setHostId(databasePath, 'changed');

    await restoreCatalog({ file, databasePath, socketPath });

    expect(hostId(databasePath)).toBe(original);
    const state = await readdir(join(root, 'state'));
    const saved = state.find((name) => /^catalog\.db\.pre-restore-[^.]*Z$/.test(name));
    expect(hostId(join(root, 'state', saved!))).toBe('changed');
  });

  it('includes commits that are still only in the write-ahead log', async () => {
    const writer = new Database(databasePath);
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.prepare('update catalog_identity set host_id = ?').run('from-wal');
    try {
      const file = await backupCatalog({ databasePath, targetDir: target, keep: 14 });
      expect(hostId(file)).toBe('from-wal');
      // One self-contained file: nothing for the shared folder to lose.
      expect(await readdir(target)).toHaveLength(1);
    } finally {
      writer.close();
    }
  });

  it('drops a leftover log instead of replaying it into the restored file', async () => {
    const file = await backupCatalog({ databasePath, targetDir: target, keep: 14 });
    const original = hostId(file);
    const writer = new Database(databasePath);
    writer.pragma('wal_autocheckpoint = 0');
    writer.prepare('update catalog_identity set host_id = ?').run('stale');
    const wal = await readFile(`${databasePath}-wal`);
    writer.close();
    await writeFile(`${databasePath}-wal`, wal);

    await restoreCatalog({ file, databasePath, socketPath });

    expect(existsSync(`${databasePath}-wal`)).toBe(false);
    expect(hostId(databasePath)).toBe(original);
  });

  it('restores onto a fresh host', async () => {
    const file = await backupCatalog({ databasePath, targetDir: target, keep: 14 });
    await rm(join(root, 'state'), { recursive: true });

    await restoreCatalog({ file, databasePath, socketPath });

    openSqliteCatalogStore(databasePath).close();
    expect(hostId(databasePath)).toBe(hostId(file));
  });

  it('keeps the newest copies and leaves other files alone', async () => {
    await writeFile(join(target, 'factory.db'), 'not ours');
    for (let n = 1; n <= 16; n++) {
      await backupCatalog({ databasePath, targetDir: target, keep: 14, now: day(n) });
    }

    const names = (await readdir(target)).sort();
    expect(names).toHaveLength(15);
    expect(names[0]).toBe('catalog-2026-01-03T04-00-00-000Z.db');
    expect(await readFile(join(target, 'factory.db'), 'utf8')).toBe('not ours');
  });

  it('never reads or writes factory.db', async () => {
    const factoryDatabase = join(root, 'state', 'factory.db');
    await writeFile(factoryDatabase, 'trust state');

    const file = await backupCatalog({ databasePath, targetDir: target, keep: 14 });
    await restoreCatalog({ file, databasePath, socketPath });

    expect(await readFile(factoryDatabase, 'utf8')).toBe('trust state');
    expect((await readdir(target)).filter((name) => name.includes('factory'))).toEqual([]);
  });

  it('does not create a missing shared folder', async () => {
    const missing = join(root, 'unmounted');

    await expect(backupCatalog({ databasePath, targetDir: missing, keep: 14 })).rejects.toThrow();
    expect(existsSync(missing)).toBe(false);
  });

  it.each(['', 'not a database'])('refuses to restore %o', async (content) => {
    const file = join(target, 'bad.db');
    await writeFile(file, content);
    const before = hostId(databasePath);

    await expect(restoreCatalog({ file, databasePath, socketPath })).rejects.toThrow();

    const leftovers = (await readdir(join(root, 'state'))).filter((name) => /restore/.test(name));
    expect(leftovers).toEqual([]);
    expect(hostId(databasePath)).toBe(before);
  });

  it('refuses to restore while something answers on the server socket', async () => {
    const file = await backupCatalog({ databasePath, targetDir: target, keep: 14 });
    server = createServer();
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));

    await expect(restoreCatalog({ file, databasePath, socketPath })).rejects.toThrow(/stop/i);
  });

  it('reports the newest copy', async () => {
    expect(await newestCatalogBackup(target)).toBeUndefined();
    await backupCatalog({ databasePath, targetDir: target, keep: 14, now: day(2) });
    await backupCatalog({ databasePath, targetDir: target, keep: 14, now: day(1) });

    expect((await newestCatalogBackup(target))?.takenAt).toEqual(day(2));
  });
});

describe('backup and restore commands', () => {
  const config = (argv: string[], env: NodeJS.ProcessEnv = { EMDASH_WS_BACKUP_TARGET: target }) => {
    const loaded = loadWorkspaceServerConfig(
      argv,
      { EMDASH_WS_SOCKET_PATH: socketPath, ...env },
      []
    );
    if (!loaded.success) throw new Error(loaded.error.message);
    return loaded.data;
  };

  it('runs from the command line config', async () => {
    await backupCommand(config(['backup', '--keep', '1']));
    await backupCommand(config(['backup', '--keep', '1']));
    const [name, ...rest] = await readdir(target);
    expect(rest).toEqual([]);

    await restoreCommand(config(['restore', join(target, name!)]));
  });

  it('refuses without a target, a bad --keep or a missing file argument', async () => {
    await expect(backupCommand(config(['backup'], {}))).rejects.toThrow(/BACKUP_TARGET/);
    await expect(backupCommand(config(['backup', '--keep', '0']))).rejects.toThrow(/--keep/);
    await expect(restoreCommand(config(['restore']))).rejects.toThrow(/usage/);
  });
});

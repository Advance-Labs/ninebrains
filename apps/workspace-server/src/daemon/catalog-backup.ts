import { chmod, copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { withFileLock } from './lock';
import { daemonPaths } from './paths';
import { probeDaemon } from './probe';

// Ninebrains: `catalog.db` is the only database backed up or restored (R5-11).
const BACKUP_NAME = /^catalog-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.db$/;

export const DEFAULT_BACKUP_KEEP = 14;

export type CatalogBackup = { path: string; takenAt: Date };

const fileStamp = (date: Date) => date.toISOString().replace(/[:.]/g, '-');

/** Newest first. Anything this module did not name is ignored, so pruning never touches it. */
async function listBackups(targetDir: string): Promise<CatalogBackup[]> {
  return (await readdir(targetDir))
    .flatMap((name) => {
      const match = BACKUP_NAME.exec(name);
      if (!match) return [];
      const [, day, hour, minute, second, ms] = match;
      const takenAt = new Date(`${day}T${hour}:${minute}:${second}.${ms}Z`);
      return [{ path: join(targetDir, name), takenAt }];
    })
    .sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
}

export async function newestCatalogBackup(targetDir: string): Promise<CatalogBackup | undefined> {
  return (await listBackups(targetDir))[0];
}

/**
 * Copies the live catalog into `targetDir` with SQLite's online backup API and keeps the newest
 * `keep` copies. `targetDir` must exist: creating it would hide an unmounted shared folder.
 */
export async function backupCatalog(options: {
  databasePath: string;
  targetDir: string;
  keep: number;
  now?: Date;
}): Promise<string> {
  const { databasePath, targetDir, keep, now = new Date() } = options;
  const name = `catalog-${fileStamp(now)}.db`;
  // Staged next to the source because SQLite's locking is unreliable on a VirtualBox share.
  const staged = `${databasePath}.backup-${process.pid}`;
  const partial = join(targetDir, `.${name}.partial`);
  try {
    const source = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      await source.backup(staged);
    } finally {
      source.close();
    }
    const copy = new Database(staged);
    try {
      // The copy inherits WAL mode, which a shared folder cannot open (no shared memory).
      copy.pragma('journal_mode = DELETE');
    } finally {
      copy.close();
    }
    await copyFile(staged, partial);
    await rename(partial, join(targetDir, name));
  } finally {
    await removeDatabase(staged);
    await rm(partial, { force: true });
  }
  for (const old of (await listBackups(targetDir)).slice(keep)) await rm(old.path, { force: true });
  return join(targetDir, name);
}

/**
 * Puts a backup back in place of the catalog. The server must be stopped. What was there is kept as
 * `catalog.db.pre-restore-<time>` (with its log, so it still opens).
 */
export async function restoreCatalog(options: {
  file: string;
  databasePath: string;
  socketPath?: string;
  now?: Date;
}): Promise<void> {
  const { file, databasePath, now = new Date() } = options;
  const paths = daemonPaths(options.socketPath);
  await withFileLock(paths.lockPath, async () => {
    const health = await probeDaemon(paths.socketPath);
    if (health.success || health.error.type !== 'not-running') {
      throw new Error(`stop the workspace server before restoring (${paths.socketPath} is in use)`);
    }
    await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
    const staged = `${databasePath}.restore-${process.pid}`;
    try {
      await copyFile(file, staged);
      await chmod(staged, 0o600);
      assertCatalog(staged, basename(file));
      const saved = `${databasePath}.pre-restore-${fileStamp(now)}`;
      await copyIfPresent(databasePath, saved);
      await copyIfPresent(`${databasePath}-wal`, `${saved}-wal`);
      // Before the rename: SQLite would replay a leftover log into the restored file.
      await rm(`${databasePath}-wal`, { force: true });
      await rm(`${databasePath}-shm`, { force: true });
      await rename(staged, databasePath);
    } finally {
      await removeDatabase(staged);
    }
  });
}

function assertCatalog(path: string, label: string): void {
  try {
    const database = new Database(path, { fileMustExist: true });
    try {
      const check = database.pragma('quick_check', { simple: true });
      if (check !== 'ok') throw new Error(String(check));
      if (!database.prepare('select host_id from catalog_identity').get()) {
        throw new Error('it has no host id');
      }
    } finally {
      database.close();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is not a usable catalog backup: ${reason}`, { cause: error });
  }
}

async function copyIfPresent(from: string, to: string): Promise<void> {
  await copyFile(from, to).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function removeDatabase(path: string): Promise<void> {
  for (const suffix of ['', '-wal', '-shm']) await rm(`${path}${suffix}`, { force: true });
}

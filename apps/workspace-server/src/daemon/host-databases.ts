/**
 * Local pre-upgrade copies of the host's databases (O-06), kept next to each database for rollback
 * only. `upgrade` runs these as the database's owner, so root never opens a path another user can
 * replace.
 */
import { chmod, copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** In the factory's state dir: tells the next start to expire every open escalation (§3.1). */
export const EXPIRE_ESCALATIONS_MARKER = 'expire-open-escalations';

const COPIES = 'pre-upgrade';
const copyOf = (path: string) => join(dirname(path), COPIES, basename(path));

// Loaded here so the other commands do not print Node's experimental-SQLite warning.
const sqlite = () => process.getBuiltinModule('node:sqlite');

/** Replaces each database's copy. A database that does not exist yet leaves no copy behind. */
export async function copyDatabases(paths: string[]): Promise<void> {
  for (const path of paths) {
    const copy = copyOf(path);
    const partial = `${copy}.partial`;
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    await rm(partial, { force: true });
    if (!(await exists(path))) {
      await rm(copy, { force: true });
      continue;
    }
    const source = new (sqlite().DatabaseSync)(path, { readOnly: true });
    try {
      await sqlite().backup(source, partial);
    } finally {
      source.close();
    }
    await chmod(partial, 0o600);
    await rename(partial, copy);
  }
}

/**
 * Puts back the copy of every database whose schema moved since it was taken, and returns their
 * names. The servers must be stopped.
 */
export async function restoreDatabases(paths: string[]): Promise<string[]> {
  const restored: string[] = [];
  for (const path of paths) {
    const copy = copyOf(path);
    if (!(await exists(copy)) || schemaOf(path) === schemaOf(copy)) continue;
    const staged = `${path}.restore`;
    await copyFile(copy, staged);
    await chmod(staged, 0o600);
    // Before the rename: SQLite would replay a leftover log into the restored file.
    await rm(`${path}-wal`, { force: true });
    await rm(`${path}-shm`, { force: true });
    await rename(staged, path);
    restored.push(basename(path));
  }
  return restored;
}

export async function requestEscalationExpiry(stateDir: string): Promise<void> {
  await writeFile(join(stateDir, EXPIRE_ESCALATIONS_MARKER), '');
}

/** Everything a migration can move; null when the file cannot be read as a database. */
function schemaOf(path: string): string | null {
  try {
    const db = new (sqlite().DatabaseSync)(path, { readOnly: true });
    try {
      const objects = db
        .prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name')
        .all();
      // factory.db keeps its version in `meta`; the sqlite-store primitive keeps a ledger.
      const has = (table: string) =>
        objects.some((o) => o['type'] === 'table' && o['name'] === table);
      const ledgers = [
        has('meta') && db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").all(),
        has('__emdash_migrations') && db.prepare('SELECT tag, hash FROM __emdash_migrations').all(),
      ];
      return JSON.stringify([db.prepare('PRAGMA user_version').get(), objects, ledgers]);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );

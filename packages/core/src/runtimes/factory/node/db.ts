/**
 * `factory.db` in the state dir. The factory process has already checked `meta(schema_version)` and
 * refused a newer file (`apps/workspace-server/src/factory/main.ts`) before any store opens it.
 */
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export function openFactoryDb(stateDir: string, schema: string): DatabaseSync {
  if (!stateDir) throw new Error('the factory state dir is not set');
  // Loaded here so importing the factory does not print Node's experimental-SQLite warning.
  const sqlite = process.getBuiltinModule('node:sqlite');
  const db = new sqlite.DatabaseSync(join(stateDir, 'factory.db'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; ${schema}`);
  return db;
}

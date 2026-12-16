import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, rmSync, statSync } from 'node:fs';
import { eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import {
  catalogSnapshotSchema,
  type CatalogChange,
  type CatalogData,
  type CatalogKind,
  type CatalogTask,
} from '#runtimes/catalog/api';
import type { CatalogStore } from '../store';
import {
  catalogConversationLinks,
  catalogIdentity,
  catalogProjects,
  catalogTasks,
  catalogTerminals,
  catalogTombstones,
} from './schema';
import { catalogDatabase, type CatalogDb } from './store';

/**
 * Opens the catalog at `databasePath`, creating it only if no file is there.
 *
 * Desktops treat a new `hostId` as a wiped host, so a file that exists but is damaged, empty or has
 * no identity throws instead of being replaced.
 */
export function openSqliteCatalogStore(databasePath: string): CatalogStore {
  if (databasePath === ':memory:') {
    const handle = catalogDatabase.open(databasePath);
    writeIdentity(handle);
    return createStore(handle);
  }

  if (!entryExists(databasePath)) createDatabase(databasePath);
  let handle: StoreHandle<CatalogDb> | undefined;
  try {
    // SQLite would silently turn an empty file into a new database.
    if (statSync(databasePath).size === 0) throw new Error('the file is empty');
    handle = catalogDatabase.open(databasePath);
    readData(handle);
    return createStore(handle);
  } catch (error) {
    handle?.close();
    throw new Error(
      `The catalog database at ${databasePath} cannot be read and was left in place: ${describe(error)}`,
      { cause: error }
    );
  }
}

/**
 * Builds the database under another name and renames it when complete. A crash part-way therefore
 * never leaves a file at `databasePath` that has no identity.
 */
function createDatabase(databasePath: string): void {
  // SQLite would replay a leftover log into the new database.
  if (entryExists(`${databasePath}-wal`)) {
    throw new Error(
      `The catalog database at ${databasePath} is missing but its log ${databasePath}-wal is not`
    );
  }
  const newPath = `${databasePath}.new`;
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${newPath}${suffix}`, { force: true });
  const handle = catalogDatabase.open(newPath);
  try {
    writeIdentity(handle);
  } finally {
    handle.close();
  }
  renameSync(newPath, databasePath);
}

/** True for anything at `path`, including a broken link. Throws if it cannot tell. */
function entryExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function writeIdentity({ db }: StoreHandle<CatalogDb>): void {
  db.insert(catalogIdentity).values({ id: 1, hostId: randomUUID() }).run();
}

function createStore(handle: StoreHandle<CatalogDb>): CatalogStore {
  return {
    load: () => readData(handle),
    commit: (change) => handle.transaction(() => writeChange(handle.db, change)),
    close: () => handle.close(),
  };
}

function readData({ db }: StoreHandle<CatalogDb>): CatalogData {
  const identity = db.select().from(catalogIdentity).get();
  if (!identity) throw new Error('it has no host id');
  const tasks = db.select().from(catalogTasks).all().map(rowToTask);
  return {
    snapshot: catalogSnapshotSchema.parse({
      hostId: identity.hostId,
      projects: keyBy(db.select().from(catalogProjects).all(), 'id'),
      tasks: keyBy(tasks, 'id'),
      terminals: keyBy(db.select().from(catalogTerminals).all(), 'id'),
      conversationLinks: keyBy(db.select().from(catalogConversationLinks).all(), 'conversationId'),
    }),
    tombstones: db.select().from(catalogTombstones).all(),
  };
}

/** Children go first, so foreign keys reject a change that would orphan a record. */
const REMOVAL_ORDER: readonly CatalogKind[] = ['conversation-link', 'terminal', 'task', 'project'];

function writeChange(db: CatalogDb, change: CatalogChange): void {
  for (const kind of REMOVAL_ORDER) {
    for (const ref of change.removed) {
      if (ref.kind === kind) removeRow(db, kind, ref.id);
    }
  }
  for (const tombstone of change.tombstones) db.insert(catalogTombstones).values(tombstone).run();
  for (const project of change.projects) {
    db.insert(catalogProjects)
      .values(project)
      .onConflictDoUpdate({ target: catalogProjects.id, set: allColumns(catalogProjects) })
      .run();
  }
  for (const task of change.tasks) {
    db.insert(catalogTasks)
      .values(taskToRow(task))
      .onConflictDoUpdate({ target: catalogTasks.id, set: allColumns(catalogTasks) })
      .run();
  }
  for (const terminal of change.terminals) {
    db.insert(catalogTerminals)
      .values(terminal)
      .onConflictDoUpdate({ target: catalogTerminals.id, set: allColumns(catalogTerminals) })
      .run();
  }
  for (const link of change.conversationLinks) {
    db.insert(catalogConversationLinks)
      .values(link)
      .onConflictDoUpdate({
        target: catalogConversationLinks.conversationId,
        set: allColumns(catalogConversationLinks),
      })
      .run();
  }
}

function removeRow(db: CatalogDb, kind: CatalogKind, id: string): void {
  switch (kind) {
    case 'project':
      db.delete(catalogProjects).where(eq(catalogProjects.id, id)).run();
      break;
    case 'task':
      db.delete(catalogTasks).where(eq(catalogTasks.id, id)).run();
      break;
    case 'terminal':
      db.delete(catalogTerminals).where(eq(catalogTerminals.id, id)).run();
      break;
    case 'conversation-link':
      db.delete(catalogConversationLinks)
        .where(eq(catalogConversationLinks.conversationId, id))
        .run();
      break;
  }
}

/** Every column takes the value the insert carried. */
function allColumns(table: SQLiteTable): Record<string, SQL> {
  return Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([field, column]) => [
      field,
      sql`excluded.${sql.identifier(column.name)}`,
    ])
  );
}

type TaskRow = typeof catalogTasks.$inferSelect;

function taskToRow(task: CatalogTask): TaskRow {
  const { linkedIssue } = task;
  return { ...task, linkedIssue: linkedIssue === null ? null : JSON.stringify(linkedIssue) };
}

function rowToTask(row: TaskRow): CatalogTask {
  return { ...row, linkedIssue: row.linkedIssue === null ? null : JSON.parse(row.linkedIssue) };
}

function keyBy<T, K extends keyof T>(rows: readonly T[], key: K): Record<string, T> {
  return Object.fromEntries(rows.map((row) => [row[key], row]));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

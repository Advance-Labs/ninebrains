import type Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { DurableSqliteStore } from '#primitives/sqlite-store/api';
import { betterSqlite3Driver, defineDurableSqliteStore } from '#primitives/sqlite-store/node';
import { assertSqliteStoreInvariants } from '#primitives/sqlite-store/testing';
import { migrations } from './migrations/migrations.generated';
import * as schema from './schema';

export type CatalogDb = BetterSQLite3Database<typeof schema>;

/** The catalog's own SQLite file. Open it through `openSqliteCatalogStore`, which owns identity. */
export const catalogDatabase: DurableSqliteStore<CatalogDb, Database.Database> =
  defineDurableSqliteStore({
    name: 'catalog',
    driver: betterSqlite3Driver,
    migrations,
    createOrm: (connection) => drizzle(connection.native, { schema }),
    backup: { retain: 2 },
    postMigrate: [
      // In WAL mode SQLite may default to NORMAL, where a power cut can undo a commit that
      // desktops have already seen.
      (connection) => connection.exec('PRAGMA synchronous = FULL'),
      // On every open, not only after a migration: the file is small and is read whole anyway, and
      // desktops delete their mirror rows based on what it says.
      assertSqliteStoreInvariants,
    ],
  });

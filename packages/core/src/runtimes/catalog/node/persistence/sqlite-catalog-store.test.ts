import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertSqliteStoreInvariants } from '#primitives/sqlite-store/testing';
import type { ImportBatchInput } from '#runtimes/catalog/api';
import { CatalogRuntime } from '../runtime';
import { openSqliteCatalogStore } from './sqlite-catalog-store';
import { catalogDatabase } from './store';

const project = { id: 'p1', createdAt: 1, repositoryWorkspaceId: 'repo-1', name: 'Ninebrains' };
const task = {
  id: 't1',
  createdAt: 1,
  projectId: 'p1',
  name: 'Task',
  status: 'todo',
  statusChangedAt: 1,
  isPinned: true,
  archivedAt: 5,
  linkedIssue: { version: '1', data: { id: 'ENG-1', labels: ['a'] } },
  workspaceId: 'w1',
  type: 'automation-run',
  automationRunId: 'r1',
};
const terminal = {
  id: 'x1',
  createdAt: 1,
  projectId: 'p1',
  taskId: 't1',
  name: 'Terminal',
  shellId: 'bash',
};
const link = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  isInitialConversation: true,
};
const batch: ImportBatchInput = {
  projects: [project],
  tasks: [task],
  terminals: [terminal],
  conversationLinks: [link],
};

let directory: string;
let databasePath: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'catalog-store-'));
  databasePath = path.join(directory, 'catalog.db');
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

function withRuntime<T>(action: (runtime: CatalogRuntime) => T): T {
  const store = openSqliteCatalogStore(databasePath);
  const runtime = new CatalogRuntime({ store });
  try {
    return action(runtime);
  } finally {
    runtime.dispose();
    store.close();
  }
}

function load() {
  const store = openSqliteCatalogStore(databasePath);
  try {
    return store.load();
  } finally {
    store.close();
  }
}

/** Edits the file behind the store's back. */
function editDatabase(edit: (database: Database.Database) => void): void {
  const database = new Database(databasePath);
  try {
    edit(database);
  } finally {
    database.close();
  }
}

describe('openSqliteCatalogStore', () => {
  it('applies its migrations', async () => {
    const handle = await catalogDatabase.openTemp();
    try {
      assertSqliteStoreInvariants(handle.connection);
    } finally {
      handle.close();
    }
  });

  it('keeps the records and the host id across a restart', () => {
    withRuntime((runtime) => expect(runtime.importBatch(batch).success).toBe(true));
    const first = load();
    expect(first.snapshot).toMatchObject({
      projects: { p1: { ...project, revision: 1 } },
      tasks: { t1: { ...task, revision: 1 } },
      terminals: { x1: { ...terminal, revision: 1 } },
      conversationLinks: { c1: link },
    });
    expect(load()).toEqual(first);
  });

  it('remembers deleted ids across a restart', () => {
    withRuntime((runtime) => {
      runtime.importBatch(batch);
      runtime.remove({ kind: 'project', id: 'p1' });
    });
    withRuntime((runtime) => {
      expect(runtime.createProject(project)).toMatchObject({
        error: { type: 'deleted', kind: 'project', id: 'p1' },
      });
      expect(runtime.importBatch(batch)).toMatchObject({
        data: { projectIds: {}, skippedDeleted: [{ id: 'p1' }, { id: 't1' }, { id: 'x1' }, {}] },
      });
    });
    expect(load().tombstones).toHaveLength(3);
  });

  it('writes none of a change that fails part-way', () => {
    const store = openSqliteCatalogStore(databasePath);
    try {
      const before = store.load();
      const record = { updatedAt: 1, revision: 1 };
      expect(() =>
        store.commit({
          removed: [],
          tombstones: [{ kind: 'task', id: 'gone', deletedAt: 1 }],
          projects: [{ ...project, ...record }],
          tasks: [{ ...task, ...record, projectId: 'no-such-project' }],
          terminals: [],
          conversationLinks: [],
        })
      ).toThrow(/FOREIGN KEY/);
      expect(store.load()).toEqual(before);
    } finally {
      store.close();
    }
  });

  it('waits for the disk on every commit', () => {
    const handle = catalogDatabase.open(databasePath);
    try {
      expect(handle.connection.get('PRAGMA synchronous')).toEqual({ synchronous: 2 });
      expect(handle.connection.get('PRAGMA journal_mode')).toEqual({ journal_mode: 'wal' });
    } finally {
      handle.close();
    }
  });

  it('starts over after a crash during creation', () => {
    writeFileSync(`${databasePath}.new`, 'half-written');
    expect(load().snapshot.projects).toEqual({});
    expect(readdirSync(directory)).toEqual(['catalog.db']);
  });

  describe('refuses to replace a catalog it cannot read', () => {
    const damage: Record<string, () => void> = {
      'is not a database': () => writeFileSync(databasePath, 'not a database, not at all'),
      'is empty': () => writeFileSync(databasePath, ''),
      'is cut short': () =>
        writeFileSync(databasePath, readFileSync(databasePath).subarray(0, 8_192)),
      'has a damaged page': () => {
        const bytes = readFileSync(databasePath);
        bytes.fill(0xff, 4_096, 3 * 4_096);
        writeFileSync(databasePath, bytes);
      },
      'has no host id': () => editDatabase((db) => db.exec('DELETE FROM catalog_identity')),
      'has a malformed host id': () =>
        editDatabase((db) => db.exec(`UPDATE catalog_identity SET host_id = 'x'`)),
      'has a malformed record': () =>
        editDatabase((db) => db.exec(`UPDATE catalog_tasks SET linked_issue = '{"version":'`)),
      'has an orphaned record': () =>
        editDatabase((db) => {
          db.pragma('foreign_keys = OFF');
          db.exec('DELETE FROM catalog_projects');
        }),
      'has lost a table': () => editDatabase((db) => db.exec('DROP TABLE catalog_tombstones')),
    };

    it.each(Object.entries(damage))('when the file %s', (_name, apply) => {
      withRuntime((runtime) => runtime.importBatch(batch));
      apply();
      const copy = `${databasePath}.copy`;
      copyFileSync(databasePath, copy);

      // Twice: a failed start must not make the next one succeed.
      expect(() => openSqliteCatalogStore(databasePath)).toThrow(/was left in place/);
      expect(() => openSqliteCatalogStore(databasePath)).toThrow(/was left in place/);
      expect(readFileSync(databasePath).equals(readFileSync(copy))).toBe(true);
    });

    it('when only its log is left', () => {
      writeFileSync(`${databasePath}-wal`, 'leftover');
      expect(() => openSqliteCatalogStore(databasePath)).toThrow(/is missing but its log/);
      expect(existsSync(databasePath)).toBe(false);
    });
  });
});

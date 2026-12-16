import { openFixture } from '@tooling/utils/db';
import { afterEach, describe, expect, it } from 'vitest';

const CATALOG_TABLES = [
  'host_catalog_hidden_projects',
  'host_catalog_project_merges',
  'host_catalog_records',
  'host_catalog_state',
];

describe('0047 host catalog', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  afterEach(() => {
    fixture?.close();
  });

  it('adds empty catalog tables and keeps every project and task', async () => {
    fixture = await openFixture('pre-0047');

    for (const table of CATALOG_TABLES) {
      expect(fixture.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM projects').get()).toEqual({ n: 3 });
    expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 5 });
  });

  it('drops a host’s sync state with the machine, and no project', async () => {
    fixture = await openFixture('pre-0047');
    const { sqlite } = fixture;
    sqlite.pragma('foreign_keys = ON');
    sqlite
      .prepare(
        `INSERT INTO ssh_connections (id, name, host, username) VALUES ('ssh-x', 'x', 'x', 'u')`
      )
      .run();
    sqlite.prepare(`INSERT INTO host_catalog_state VALUES ('ssh-x', 'host', 1)`).run();
    sqlite.prepare(`INSERT INTO host_catalog_records VALUES ('ssh-x', 'project', 'p')`).run();
    sqlite.prepare(`INSERT INTO host_catalog_hidden_projects VALUES ('p', 'ssh-x', 1)`).run();

    sqlite.prepare(`DELETE FROM ssh_connections WHERE id = 'ssh-x'`).run();

    for (const table of CATALOG_TABLES) {
      expect(sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    expect(sqlite.prepare('SELECT count(*) AS n FROM projects').get()).toEqual({ n: 3 });
  });
});

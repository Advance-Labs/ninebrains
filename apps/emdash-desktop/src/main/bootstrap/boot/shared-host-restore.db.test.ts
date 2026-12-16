import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CatalogRuntime,
  createCatalogController,
  openSqliteCatalogStore,
} from '@emdash/core/runtimes/catalog/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCatalogHarness,
  HOST,
  type CatalogHarness,
} from '@core/features/host-catalog/node/testing/catalog-harness';

/** Two desktops and the host's real SQLite catalog, which goes back to an older copy of its file. */
describe('a host catalog restored from a backup', () => {
  let directory: string;
  let host: ReturnType<typeof openHost>;
  let desktops: CatalogHarness[];

  const live = () => path.join(directory, 'catalog.db');
  const backup = () => path.join(directory, 'backup.db');

  function openHost() {
    const store = openSqliteCatalogStore(live());
    const runtime = new CatalogRuntime({ store });
    return {
      runtime,
      controller: createCatalogController(runtime),
      close() {
        runtime.dispose();
        store.close();
      },
    };
  }

  beforeEach(async () => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'catalog-restore-'));
    host = openHost();
    desktops = [
      await createCatalogHarness(host.controller),
      await createCatalogHarness(host.controller),
    ];
  });
  afterEach(async () => {
    for (const desktop of desktops) await desktop.dispose();
    host.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 3000 });
  const tables = ['projects', 'tasks', 'terminals'] as const;
  const rows = (desktop: CatalogHarness) =>
    Object.fromEntries(tables.map((table) => [table, desktop.ids(table)]));

  /** Stops the host, so that its log is written into the file, and starts it again. */
  async function restartHost(between: () => void): Promise<void> {
    host.close();
    between();
    host = openHost();
    for (const desktop of desktops) await desktop.moveToHost(host.controller);
  }
  const takeBackup = () => restartHost(() => copyFileSync(live(), backup()));
  const restoreBackup = () =>
    restartHost(() => {
      for (const suffix of ['-wal', '-shm']) rmSync(`${live()}${suffix}`, { force: true });
      copyFileSync(backup(), live());
    });

  /** One project with one task, terminal and linked conversation, made on the first desktop. */
  async function shareFamily(name: string): Promise<void> {
    const [a, b] = desktops as [CatalogHarness, CatalogHarness];
    a.addProject(name);
    a.addTask(`${name}-task`, name);
    a.addTerminal(`${name}-shell`, `${name}-task`, name);
    a.addConversation(`${name}-chat`, `${name}-task`, name);
    b.addWorkspace(`ws-${name}`);
    b.addConversation(`${name}-chat`);
    await a.service.attachHost(HOST);
    await b.service.attachHost(HOST);
    await eventually(() => {
      expect(b.ids('projects')).toContain(name);
      expect(b.row('conversations', `${name}-chat`)?.task_id).toBe(`${name}-task`);
    });
  }

  it('gets back everything made since, parents included, and no desktop loses a row', async () => {
    const [a, b] = desktops as [CatalogHarness, CatalogHarness];
    await shareFamily('old');
    await takeBackup();
    await shareFamily('new');
    a.addTerminal('old-shell-2', 'old-task', 'old');
    await a.service.attachHost(HOST);
    await eventually(() => expect(b.ids('terminals')).toContain('old-shell-2'));
    const before = rows(a);
    expect(before.projects).toEqual(['new', 'old']);
    expect(rows(b)).toEqual(before);

    await restoreBackup();
    const restored = await a.snapshot();
    expect(Object.keys(restored.projects)).toEqual(['old']);
    expect(Object.keys(restored.terminals)).toEqual(['old-shell']);
    await Promise.all([a.service.attachHost(HOST), b.service.attachHost(HOST)]);

    await eventually(async () => {
      const snapshot = await a.snapshot();
      expect(Object.keys(snapshot.projects).sort()).toEqual(['new', 'old']);
      expect(snapshot.tasks['new-task']?.projectId).toBe('new');
      expect(snapshot.terminals['new-shell']?.taskId).toBe('new-task');
      expect(snapshot.terminals['old-shell-2']?.taskId).toBe('old-task');
      expect(snapshot.conversationLinks['new-chat']?.taskId).toBe('new-task');
    });
    for (const desktop of desktops) {
      expect(rows(desktop)).toEqual(before);
      expect(desktop.row('conversations', 'new-chat')?.task_id).toBe('new-task');
      expect(desktop.errors).toEqual([]);
    }

    // What the host got back is shared as before: a deletion still reaches both.
    expect(host.runtime.remove({ kind: 'project', id: 'new' }).success).toBe(true);
    await eventually(() => {
      for (const desktop of desktops) {
        expect(rows(desktop)).toEqual({
          projects: ['old'],
          tasks: ['old-task'],
          terminals: ['old-shell', 'old-shell-2'],
        });
        expect(desktop.row('conversations', 'new-chat')?.task_id).toBeNull();
      }
    });
  });

  it('still applies a deletion that is older than the backup', async () => {
    const [a, b] = desktops as [CatalogHarness, CatalogHarness];
    await shareFamily('p');
    b.service.detachHost(HOST);
    host.runtime.remove({ kind: 'task', id: 'p-task' });
    await eventually(() => expect(a.ids('tasks')).toEqual([]));
    await takeBackup();
    await restoreBackup();

    await b.service.attachHost(HOST);

    expect(rows(b)).toEqual({ projects: ['p'], tasks: [], terminals: [] });
    expect(b.row('conversations', 'p-chat')?.task_id).toBeNull();
    expect((await b.snapshot()).tasks).toEqual({});
  });
});

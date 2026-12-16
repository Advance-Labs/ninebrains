import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskService } from '@core/features/tasks/api/node/task-service';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { RETRY_DELAY_MS } from './pending-catalog-work';
import { rememberUnpublishedWorkspace, WorkspaceLinkPublisher } from './workspace-link-publisher';

describe('WorkspaceLinkPublisher', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let shared: Awaited<ReturnType<typeof seedSharedHost>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    shared = await seedSharedHost(fixture);
    shared.seedWorktree('ws-1', { owned: true });
    await shared.seedTask('task-1', null);
    fixture.sqlite.exec(`UPDATE tasks SET workspace_id = 'ws-1'`);
    fixture.sqlite.exec(
      `UPDATE workspaces SET observed_status = NULL, last_create_outcome = NULL WHERE id = 'ws-1'`
    );
    fixture.db.transaction((tx) => rememberUnpublishedWorkspace(tx, 'task-1'));
  });
  afterEach(() => fixture.close());

  const published = () => shared.gateway.snapshot(shared.host).tasks['task-1']?.workspaceId;
  const markers = () =>
    fixture.sqlite.prepare(`SELECT key FROM kv WHERE key LIKE 'shared-catalog:%'`).all().length;
  const finishCreation = () =>
    fixture.sqlite.exec(`UPDATE workspaces SET observed_status = 'present' WHERE id = 'ws-1'`);
  const publisher = () => new WorkspaceLinkPublisher({ db: fixture.db, catalogs: shared.catalogs });

  it('waits for the worktree to exist', async () => {
    await publisher().publish();
    expect(published()).toBeNull();
    expect(markers()).toBe(1);
  });

  it('publishes after a restart, when the workspace sync reports the worktree', async () => {
    const stop = publisher().start();
    finishCreation();
    appDbPokes.workspaces.poke({});
    await vi.waitFor(() => expect(published()).toBe('ws-1'));
    await vi.waitFor(() => expect(markers()).toBe(0));
    stop();
  });

  it('tries again after being offline', async () => {
    finishCreation();
    shared.gateway.setMode(shared.host, 'unreachable');
    await publisher().publish();
    expect(markers()).toBe(1);
    shared.gateway.setMode(shared.host, 'shared');
    await publisher().publish();
    expect(published()).toBe('ws-1');
    expect(markers()).toBe(0);
  });

  it('tries again by itself after a temporary failure on the host', async () => {
    finishCreation();
    shared.gateway.failNext({ type: 'rejected', message: 'disk I/O error' });
    vi.useFakeTimers();
    const stop = publisher().start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(published()).toBeNull();
      expect(markers()).toBe(1);
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      expect(published()).toBe('ws-1');
      expect(markers()).toBe(0);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it.each([
    { type: 'already-deleted', kind: 'task', id: 'task-1' },
    { type: 'not-found', kind: 'task', id: 'task-1' },
  ] as const)('forgets a task the host answers $type for', async (failure) => {
    finishCreation();
    shared.gateway.failNext(failure);
    await publisher().publish();
    expect(markers()).toBe(0);
  });

  it('serves a request that arrives while the previous run is ending', async () => {
    finishCreation();
    fixture.sqlite.exec(`DELETE FROM kv`);
    const links = publisher();
    void links.publish();
    fixture.db.transaction((tx) => rememberUnpublishedWorkspace(tx, 'task-1'));
    await links.publish();
    expect(published()).toBe('ws-1');
  });

  it('publishes the worktree a task was opened in, when that is not the one it had', async () => {
    finishCreation();
    fixture.sqlite.exec(`DELETE FROM kv; UPDATE tasks SET workspace_id = NULL`);
    const links = publisher();
    const service = new TaskService({
      db: fixture.db,
      sessions: { registerTask: async () => {} },
      workspaceLinks: links,
    } as never);
    await (
      service as unknown as { _registerAndPersist(id: string, data: object): Promise<void> }
    )._registerAndPersist('task-1', { persistData: { workspaceId: 'ws-1' } });
    await links.publish();
    expect(published()).toBe('ws-1');
    expect(markers()).toBe(0);
  });

  it('forgets a task that was deleted meanwhile', async () => {
    finishCreation();
    fixture.sqlite.exec(`DELETE FROM tasks`);
    await publisher().publish();
    expect(markers()).toBe(0);
  });
});

import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appDbPokes } from '@core/services/app-db/node/pokes';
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
  const markers = () => fixture.sqlite.prepare(`SELECT key FROM kv WHERE key LIKE 'shared-catalog:%'`).all().length;
  const finishCreation = () =>
    fixture.sqlite.exec(`UPDATE workspaces SET observed_status = 'present' WHERE id = 'ws-1'`);
  const publisher = () =>
    new WorkspaceLinkPublisher({ db: fixture.db, catalogs: shared.catalogs });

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

  it('forgets a task that was deleted meanwhile', async () => {
    finishCreation();
    fixture.sqlite.exec(`DELETE FROM tasks`);
    await publisher().publish();
    expect(markers()).toBe(0);
  });
});

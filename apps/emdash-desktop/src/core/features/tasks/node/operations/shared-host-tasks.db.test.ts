import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveTask } from './archiveTask';
import { deleteTask, type TaskDeletionDependencies } from './deleteTask';
import { getDeletePreflight } from './getDeletePreflight';
import { renameTask } from './renameTask';
import { restoreTask } from './restoreTask';
import { setTaskPinned } from './setTaskPinned';
import { updateLinkedIssue } from './updateLinkedIssue';
import { updateTaskStatus } from './updateTaskStatus';

const telemetry = { capture: vi.fn() };
const issue = { provider: 'github', identifier: '#1', title: 'Bug', url: 'https://x.test/1' };

describe('tasks on a shared host', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let shared: Awaited<ReturnType<typeof seedSharedHost>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    shared = await seedSharedHost(fixture);
  });
  afterEach(() => fixture.close());

  const row = (id = 'task-1') =>
    fixture.sqlite.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
  const record = (id = 'task-1') => shared.gateway.snapshot(shared.host).tasks[id];
  const sessions = () => ({
    forceRemoveTask: vi.fn(async () => {}),
    teardownTask: vi.fn(async () => ok<void>()),
    stopUnloadedTask: vi.fn(async () => {}),
  });

  const changes: Array<{
    name: string;
    run: () => Promise<{ success: boolean }>;
    column: keyof typeof columns;
    field: Partial<Record<string, unknown>>;
  }> = [
    {
      name: 'rename',
      run: () => renameTask(fixture.db, shared.catalogs, 'project-1', 'task-1', 'New'),
      column: 'name',
      field: { name: 'New' },
    },
    {
      name: 'status',
      run: () => updateTaskStatus(fixture.db, shared.catalogs, 'task-1', 'done', telemetry),
      column: 'status',
      field: { status: 'done' },
    },
    {
      name: 'pin',
      run: () => setTaskPinned(fixture.db, shared.catalogs, 'task-1', true),
      column: 'is_pinned',
      field: { isPinned: true },
    },
    {
      name: 'linked issue',
      run: () =>
        updateLinkedIssue(fixture.db, shared.catalogs, 'task-1', issue as never, telemetry),
      column: 'linked_issue',
      field: { linkedIssue: issue },
    },
    {
      name: 'archive',
      run: () =>
        archiveTask(fixture.db, shared.catalogs, sessions(), 'project-1', 'task-1', telemetry),
      column: 'archived_at',
      field: { archivedAt: expect.any(Number) },
    },
  ];
  const columns = { name: 0, status: 0, is_pinned: 0, linked_issue: 0, archived_at: 0 };

  describe.each(changes)('$name', ({ run, column, field }) => {
    it('changes the host record and the local row', async () => {
      await shared.seedTask();
      const before = row()?.[column];
      expect((await run()).success).toBe(true);
      expect(record()).toMatchObject(field);
      expect(row()?.[column]).not.toEqual(before);
    });

    it('changes nothing while the host is offline', async () => {
      await shared.seedTask();
      const before = row();
      shared.gateway.setMode(shared.host, 'unreachable');
      expect(await run()).toMatchObject({
        success: false,
        error: { type: 'shared-host-unreachable', message: expect.stringContaining('Zephyr') },
      });
      expect(row()).toEqual(before);
    });

    it('writes only the local row when the server has no catalog', async () => {
      await shared.seedTask();
      const before = row()?.[column];
      shared.gateway.setMode(shared.host, 'unsupported');
      expect((await run()).success).toBe(true);
      expect(record()).not.toMatchObject(field);
      expect(row()?.[column]).not.toEqual(before);
    });
  });

  it('restores on the host and locally', async () => {
    await shared.seedTask();
    await archiveTask(fixture.db, shared.catalogs, sessions(), 'project-1', 'task-1', telemetry);
    expect((await restoreTask(fixture.db, shared.catalogs, 'task-1')).success).toBe(true);
    expect(record()?.archivedAt).toBeNull();
    expect(row()?.archived_at).toBeNull();
  });

  it('stops the sessions of an archived task this desktop never opened', async () => {
    shared.seedWorktree('ws-1', { owned: false });
    await shared.seedTask('task-1', 'ws-1');
    const manager = sessions();
    await archiveTask(fixture.db, shared.catalogs, manager, 'project-1', 'task-1', telemetry);
    expect(manager.stopUnloadedTask).toHaveBeenCalledExactlyOnceWith('task-1', 'ws-1');
  });

  it('stops no session when archiving is refused', async () => {
    await shared.seedTask('task-1', 'repo-1');
    shared.gateway.setMode(shared.host, 'unreachable');
    const manager = sessions();
    await archiveTask(fixture.db, shared.catalogs, manager, 'project-1', 'task-1', telemetry);
    expect(manager.teardownTask).not.toHaveBeenCalled();
    expect(manager.stopUnloadedTask).not.toHaveBeenCalled();
  });

  describe('delete', () => {
    function deletion() {
      const order: string[] = [];
      const deleteWorktree = vi.fn(async () => {
        order.push(record() ? 'worktree-before-record' : 'worktree-after-record');
        return ok<void>();
      });
      const dependencies = {
        db: fixture.db,
        catalogs: shared.catalogs,
        runtimes: {
          client: async () =>
            ok({ workspaceRegistry: { deleteWorktree, deleteWorkspace: async () => ok<void>() } }),
        },
        sessionCleanup: {
          resolve: async () => ({
            acpConversationIds: ['c'],
            tuiConversationIds: [],
            terminalSessionIds: [],
            tmuxSessionIdentities: [],
          }),
          killAcp: vi.fn(
            async () =>
              void order.push(record() ? 'sessions-before-record' : 'sessions-after-record')
          ),
          killTerminals: async () => {},
        },
        getMementosRuntimeClient: async () =>
          ({ deleteBySubject: async () => ok<void>() }) as never,
        telemetry,
        evictFileSearchRoot: vi.fn(),
      } satisfies TaskDeletionDependencies;
      return { dependencies, deleteWorktree, order };
    }

    it('removes the host record, then stops sessions and removes the worktree', async () => {
      shared.seedWorktree('ws-1', { owned: true });
      await shared.seedTask('task-1', 'ws-1');
      const { dependencies, order } = deletion();
      expect((await deleteTask(dependencies, { taskId: 'task-1' })).success).toBe(true);
      expect(order).toEqual(['sessions-after-record', 'worktree-after-record']);
      expect(record()).toBeUndefined();
      expect(row()).toBeUndefined();
    });

    it('removes a worktree the other computer created', async () => {
      shared.seedWorktree('ws-1', { owned: false });
      await shared.seedTask('task-1', 'ws-1');
      const { dependencies, deleteWorktree } = deletion();
      await deleteTask(dependencies, { taskId: 'task-1' });
      expect(deleteWorktree).toHaveBeenCalledOnce();
    });

    it('keeps the worktree while a task from the other computer uses it', async () => {
      shared.seedWorktree('ws-1', { owned: true });
      await shared.seedTask('task-1', 'ws-1');
      await shared.seedTask('task-2', 'ws-1');
      const { dependencies, deleteWorktree } = deletion();
      expect((await deleteTask(dependencies, { taskId: 'task-1' })).success).toBe(true);
      expect(deleteWorktree).not.toHaveBeenCalled();
      expect(record('task-2')).toBeDefined();
    });

    it('touches nothing while the host is offline', async () => {
      shared.seedWorktree('ws-1', { owned: true });
      await shared.seedTask('task-1', 'ws-1');
      shared.gateway.setMode(shared.host, 'unreachable');
      const { dependencies, order } = deletion();
      expect(await deleteTask(dependencies, { taskId: 'task-1' })).toMatchObject({
        success: false,
        error: { type: 'shared-host-unreachable' },
      });
      expect(order).toEqual([]);
      expect(row()).toBeDefined();
    });

    it('stops nothing and keeps the task when the host record cannot be removed', async () => {
      shared.seedWorktree('ws-1', { owned: true });
      await shared.seedTask('task-1', 'ws-1');
      const { dependencies, order } = deletion();
      shared.gateway.failNext({ type: 'host-unreachable' });
      expect((await deleteTask(dependencies, { taskId: 'task-1' })).success).toBe(false);
      expect(order).toEqual([]);
      expect(row()).toBeDefined();
      expect((await deleteTask(dependencies, { taskId: 'task-1' })).success).toBe(true);
      expect(record()).toBeUndefined();
      expect(row()).toBeUndefined();
    });

    it('warns about uncommitted work in a worktree the other computer created', async () => {
      shared.seedWorktree('ws-1', { owned: false });
      await shared.seedTask('task-1', 'ws-1');
      fixture.sqlite.prepare(`UPDATE workspaces SET observed_git = ? WHERE id = 'ws-1'`).run(
        JSON.stringify({
          version: '2',
          branch: 'feature',
          dirty: true,
          diffStats: null,
          ahead: 0,
          behind: 0,
          locked: false,
          prunable: false,
          headOid: null,
          upstream: null,
          prBreadcrumb: null,
        })
      );
      const attached = { requireAttached: () => ok({}) } as never;
      const preflight = await getDeletePreflight(fixture.db, attached, shared.catalogs, ['task-1']);
      expect(preflight.tasks[0]).toMatchObject({ hasWorktree: true, hasUncommittedChanges: true });
      shared.gateway.setMode(shared.host, 'unsupported');
      const unshared = await getDeletePreflight(fixture.db, attached, shared.catalogs, ['task-1']);
      expect(unshared.tasks[0]).toMatchObject({ hasWorktree: false });
    });
  });
});

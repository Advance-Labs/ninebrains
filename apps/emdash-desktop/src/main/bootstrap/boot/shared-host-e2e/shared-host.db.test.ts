import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renameTask } from '@core/features/tasks/node/operations/renameTask';
import { setTaskPinned } from '@core/features/tasks/node/operations/setTaskPinned';
import { updateTaskStatus } from '@core/features/tasks/node/operations/updateTaskStatus';
import type { Desktop } from './testing/desktop';
import { createTestHost, sharedHostUnavailable, type TestHost } from './testing/test-host';

/**
 * The X scenarios of agents/plans/shared-host/02-execution.md: two desktops with their own
 * databases on one real workspace server. X13 and X14 need a real machine.
 */
const unavailable = sharedHostUnavailable();
/** `apps/workspace-server/dist/index.mjs` of a build from before protocol 9.1. */
const olderServer = process.env['EMDASH_TEST_OLDER_WORKSPACE_SERVER'];
if (unavailable) console.warn(`Shared-host scenarios skipped: ${unavailable}`);
else if (!olderServer) {
  console.warn(
    'X9 and X12 skipped: EMDASH_TEST_OLDER_WORKSPACE_SERVER names no older server build.'
  );
}

/** How soon one desktop must see what the other did. */
const PROMPT = { timeout: 5_000, interval: 25 };
/** Connecting, or reconnecting after the server went away. */
const CONNECT = { timeout: 60_000, interval: 50 };

describe.skipIf(unavailable !== null)('two desktops on one workspace server', () => {
  const cleanup: (() => Promise<void>)[] = [];
  let host: TestHost;

  afterEach(async (context) => {
    if (context.task.result?.state === 'fail') console.error((await host.log()).slice(-6_000));
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  }, 60_000);

  async function startHost(options?: Parameters<typeof createTestHost>[0]): Promise<TestHost> {
    host = await createTestHost(options);
    cleanup.push(() => host.dispose());
    return host;
  }

  /** Each desktop gets its own copy of every module, so no in-memory event can reach the other. */
  async function open(name: string): Promise<Desktop> {
    vi.resetModules();
    const { openDesktop } = await import('./testing/desktop');
    const { openFixture } = await import('@tooling/utils/db');
    const desktop = await openDesktop({
      name,
      connectConfig: host.connectConfig,
      database: await openFixture('empty'),
    });
    cleanup.push(() => desktop.close());
    await vi.waitFor(
      () => expect(desktop.ready(), desktop.problems.join('\n')).toBe(true),
      CONNECT
    );
    return desktop;
  }

  const until = (check: () => void) => vi.waitFor(check, PROMPT);

  async function addProject(desktop: Desktop, id: string, directory: string): Promise<string> {
    const added = await desktop.addProject(id, directory);
    if (!added.success) throw new Error(JSON.stringify(added.error));
    await desktop.openProject(added.data.id);
    return added.data.id;
  }

  async function createTask(
    desktop: Desktop,
    projectId: string,
    options: { id?: string; agent?: string; worktree?: boolean } = {}
  ) {
    const id = options.id ?? randomUUID();
    const repository = desktop.row('projects', projectId)?.['repository_workspace_id'] as string;
    const result = await desktop.tasks.createTask({
      id,
      projectId,
      taskConfig: {
        version: '1',
        name: `Task ${id}`,
        ...(options.agent && {
          initialConversation: { id: options.agent, provider: 'claude', type: 'pty' as const },
        }),
      },
      workspaceConfig: options.worktree
        ? {
            version: '2',
            git: {
              kind: 'create-branch',
              branchName: `work/${id}`,
              fromBranch: { type: 'local', branch: 'main' },
            },
            workspace: { kind: 'new-worktree' },
          }
        : {
            version: '2',
            git: { kind: 'none' },
            workspace: { kind: 'repository-instance', workspaceId: repository },
          },
    });
    if (!result.success) throw new Error(JSON.stringify(result.error));
    return result.data.task;
  }

  it('X1: shows a task created on one desktop on the other, with the same ids', async () => {
    await startHost();
    const repository = await host.addRepository('repo');
    const w = await open('w');
    const m = await open('m');
    expect([w.agreedMinor(), m.agreedMinor()]).toEqual([1, 1]);

    const projectId = await addProject(w, 'project', repository);
    const agent = randomUUID();
    const task = await createTask(w, projectId, { agent, worktree: true });

    await until(() => {
      expect(m.ids('projects')).toEqual([projectId]);
      expect(m.row('tasks', task.id)).toMatchObject({
        name: task.name,
        project_id: projectId,
        workspace_id: w.row('tasks', task.id)?.['workspace_id'],
      });
      expect(m.row('conversations', agent)).toMatchObject({ task_id: task.id });
    });
    const worktree = m.row('workspaces', m.row('tasks', task.id)?.['workspace_id'] as string);
    expect(worktree).toMatchObject({ kind: 'worktree', location: 'remote' });
    await until(() => expect(existsSync(worktree?.['path'] as string)).toBe(true));
    expect([...w.problems, ...m.problems]).toEqual([]);
  }, 120_000);

  it('X7: keeps a rename and a pin made at the same time', async () => {
    await startHost();
    const w = await open('w');
    const m = await open('m');
    const projectId = await addProject(w, 'project', await host.addRepository('repo'));
    const { id } = await createTask(w, projectId);
    await until(() => expect(m.ids('tasks')).toEqual([id]));

    const [renamed, pinned] = await Promise.all([
      renameTask(w.db, w.catalogs, projectId, id, 'Renamed on W'),
      setTaskPinned(m.db, m.catalogs, id, true),
    ]);
    expect([renamed.success, pinned.success]).toEqual([true, true]);

    await until(() => {
      for (const desktop of [w, m]) {
        expect(desktop.row('tasks', id)).toMatchObject({ name: 'Renamed on W', is_pinned: 1 });
      }
    });
  }, 120_000);

  it('X8: removes a deleted task everywhere and refuses its id afterwards', async () => {
    await startHost();
    const w = await open('w');
    const m = await open('m');
    const projectId = await addProject(w, 'project', await host.addRepository('repo'));
    const { id } = await createTask(w, projectId);
    await until(() => expect(m.ids('tasks')).toEqual([id]));

    const removals = vi.spyOn(w.hostCatalog.gateway, 'remove');
    const sweeps = vi.spyOn(w.reconcileSweep, 'sweepHost');
    expect(await m.tasks.delete({ taskId: id })).toEqual({ success: true, data: undefined });

    await until(() => expect(w.ids('tasks')).toEqual([]));
    expect(removals).not.toHaveBeenCalled();
    expect(sweeps).not.toHaveBeenCalled();
    await expect(createTask(w, projectId, { id })).rejects.toThrow(/already deleted/);
    expect(w.ids('tasks')).toEqual([]);
    expect(m.ids('tasks')).toEqual([]);
  }, 120_000);

  it('keeps a worktree that another desktop’s task still uses', async () => {
    await startHost();
    const w = await open('w');
    const m = await open('m');
    const projectId = await addProject(w, 'project', await host.addRepository('repo'));
    const first = await createTask(w, projectId, { worktree: true });
    const workspaceId = w.row('tasks', first.id)?.['workspace_id'] as string;
    await until(() => expect(m.ids('tasks')).toEqual([first.id]));
    const directory = w.row('workspaces', workspaceId)?.['path'] as string;
    await until(() => expect(existsSync(directory)).toBe(true));

    // Another computer starts a task in the same worktree after W last heard from the host.
    const catalog = await m.catalog();
    w.hostCatalog.detachHost(w.host);
    const created = await catalog.createTask({
      id: 'second',
      projectId,
      name: 'Second',
      status: 'in_progress',
      statusChangedAt: 1,
      isPinned: false,
      archivedAt: null,
      linkedIssue: null,
      workspaceId,
      type: 'task',
      automationRunId: null,
      createdAt: 1,
      conversationLinks: [],
    });
    expect(created.success).toBe(true);
    expect(w.ids('tasks')).toEqual([first.id]);

    expect(
      await w.tasks.delete({ taskId: first.id, deleteWorktree: true, deleteBranch: true })
    ).toEqual({ success: true, data: undefined });
    expect(w.ids('tasks')).toEqual([]);
    await w.reconcileSweep.sweepHost(w.host);
    expect(existsSync(path.join(directory, 'README.md'))).toBe(true);

    expect(await m.tasks.delete({ taskId: 'second', deleteWorktree: true })).toMatchObject({
      success: true,
    });
    await until(() => expect(existsSync(directory)).toBe(false));
  }, 120_000);

  it.skipIf(!olderServer)(
    'X9: joins a repository both desktops added before the upgrade into one project',
    async () => {
      await startHost({ serverEntry: olderServer });
      const repository = await host.addRepository('repo');
      const w = await open('w');
      const m = await open('m');
      expect([w.agreedMinor(), m.agreedMinor()]).toEqual([0, 0]);
      const projectOnW = await addProject(w, 'project-w', repository);
      const projectOnM = await addProject(m, 'project-m', repository);
      const fromW = await createTask(w, projectOnW);
      const fromM = await createTask(m, projectOnM);
      expect(m.ids('tasks')).toEqual([fromM.id]);

      await host.server('stop');
      await host.install();
      await host.server('start');

      const all = [fromW.id, fromM.id].sort();
      await vi.waitFor(() => {
        for (const desktop of [w, m]) {
          expect(desktop.ids('projects')).toHaveLength(1);
          expect(desktop.ids('tasks')).toEqual(all);
        }
      }, CONNECT);
      expect(w.ids('projects')).toEqual(m.ids('projects'));
      const [projectId] = w.ids('projects');
      for (const desktop of [w, m]) {
        for (const id of all) expect(desktop.row('tasks', id)?.['project_id']).toBe(projectId);
        await desktop.openProject(projectId as string);
      }
      const later = await createTask(m, projectId as string);
      await until(() => expect(w.ids('tasks')).toContain(later.id));
    },
    180_000
  );

  it.skipIf(!olderServer)(
    'X12: works as before on an older server, where each desktop keeps its own tasks',
    async () => {
      await startHost({ serverEntry: olderServer });
      const w = await open('w');
      const m = await open('m');
      expect(await w.catalogs.modeForHost(w.host)).toBe('unsupported');
      const projectId = await addProject(w, 'project', await host.addRepository('repo'));
      const kept = await createTask(w, projectId, { worktree: true });
      const deleted = await createTask(w, projectId);
      const worktree = w.row('workspaces', kept.workspaceId as string)?.['path'] as string;
      await until(() => expect(existsSync(path.join(worktree, 'README.md'))).toBe(true));

      const results = [
        await renameTask(w.db, w.catalogs, projectId, kept.id, 'Renamed'),
        await setTaskPinned(w.db, w.catalogs, kept.id, true),
        await updateTaskStatus(w.db, w.catalogs, kept.id, 'done', { capture: () => {} } as never),
        await w.tasks.delete({ taskId: deleted.id }),
      ];
      expect(results.map(({ success }) => success)).toEqual([true, true, true, true]);
      expect(w.row('tasks', kept.id)).toMatchObject({
        name: 'Renamed',
        is_pinned: 1,
        status: 'done',
      });
      expect(await w.tasks.delete({ taskId: kept.id, deleteWorktree: true })).toMatchObject({
        success: true,
      });
      await until(() => expect(existsSync(worktree)).toBe(false));
      expect(w.ids('tasks')).toEqual([]);
      expect(m.ids('tasks')).toEqual([]);
      expect([...w.problems, ...m.problems]).toEqual([]);
    },
    180_000
  );

  it('X10: both desktops import again after the host loses its catalog', async () => {
    await startHost();
    const w = await open('w');
    const m = await open('m');
    const projectId = await addProject(w, 'project', await host.addRepository('repo'));
    const fromW = await createTask(w, projectId);
    await until(() => expect(m.ids('projects')).toEqual([projectId]));
    await m.openProject(projectId);
    const fromM = await createTask(m, projectId);
    const all = [fromW.id, fromM.id].sort();
    await until(() => {
      expect(w.ids('tasks')).toEqual(all);
      expect(m.ids('tasks')).toEqual(all);
    });

    const snapshot = async (desktop: Desktop) =>
      (await (await desktop.catalog()).records.state(undefined, 'snapshot').snapshot()).data;
    const before = await snapshot(w);
    await host.server('stop');
    await host.sh('find "$HOME" -name "catalog.db*" -delete');
    await host.server('start');

    await vi.waitFor(async () => {
      const after = await snapshot(w);
      expect(after.hostId).not.toBe(before.hostId);
      expect(Object.keys(after.tasks).sort()).toEqual(all);
      expect(Object.keys(after.projects)).toEqual([projectId]);
    }, CONNECT);
    for (const desktop of [w, m]) {
      expect(desktop.ids('projects')).toEqual([projectId]);
      expect(desktop.ids('tasks')).toEqual(all);
    }
  }, 120_000);
});

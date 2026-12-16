import { err, ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import type { CreateTaskParams } from '@core/primitives/tasks/api';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { tasks } from '@core/services/app-db/node/schema';
import { WorkspaceLinkPublisher } from '../workspace-link-publisher';
import { createTask } from './createTask';
import { deleteTask } from './deleteTask';

describe('createTask on a shared host', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let shared: Awaited<ReturnType<typeof seedSharedHost>>;
  let creations: WorkspaceCreations;
  const hostConversations = {
    create: vi.fn(async (input: object) => ok(input)),
    delete: vi.fn(async () => ok<void>()),
  };
  const workspaceRegistry = {
    createWorktree: vi.fn(async () => ok<void>()),
    getProjectConfig: async () =>
      ok({ resolved: { preservePatterns: { value: [], from: 'built-in' } } }),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = await openFixture('empty');
    shared = await seedSharedHost(fixture);
    creations = new WorkspaceCreations();
  });
  afterEach(() => fixture.close());

  const worktree: CreateTaskParams['workspaceConfig'] = {
    version: '2',
    git: {
      kind: 'create-branch',
      branchName: 'feature/x',
      fromBranch: { type: 'local', branch: 'main' },
    },
    workspace: { kind: 'new-worktree' },
  };
  const inRepository: CreateTaskParams['workspaceConfig'] = {
    version: '2',
    git: { kind: 'none' },
    workspace: { kind: 'repository-instance', workspaceId: 'repo-1' },
  };

  function create(workspaceConfig: CreateTaskParams['workspaceConfig'] = worktree) {
    const project = {
      project: { id: 'project-1', path: '/repo', repositoryWorkspaceId: 'repo-1' },
      repoPath: '/repo',
      host: shared.host,
      workspaceRegistry,
      gitRepository: {
        getEffectiveRemotes: async () => ({ baseRemote: 'origin', pushRemote: 'origin' }),
      },
    };
    return createTask(
      fixture.db,
      { requireAttached: () => ok(project) } as never,
      { resolveWorktreeRoot: async () => ok('/worktrees') } as never,
      {
        client: async () => ok({ conversations: hostConversations, workspaceRegistry }),
      } as never,
      creations,
      shared.catalogs,
      {
        id: 'task-1',
        projectId: 'project-1',
        taskConfig: {
          version: '1',
          name: 'Task',
          initialConversation: { id: 'conv-1', provider: 'claude', type: 'acp', title: '' },
        },
        workspaceConfig,
      } as CreateTaskParams
    );
  }

  const row = () =>
    fixture.sqlite.prepare(`SELECT * FROM tasks WHERE id = 'task-1'`).get() as
      | { workspace_id: string }
      | undefined;
  const snapshot = () => shared.gateway.snapshot(shared.host);
  const markers = () =>
    fixture.sqlite.prepare(`SELECT key FROM kv WHERE key LIKE 'shared-catalog:%'`).all().length;

  it('creates the host record with its conversation and withholds the unfinished worktree', async () => {
    const result = await create();
    expect(result.success).toBe(true);
    expect(snapshot().tasks['task-1']).toMatchObject({ name: 'Task', workspaceId: null });
    expect(snapshot().conversationLinks['conv-1']).toMatchObject({
      taskId: 'task-1',
      isInitialConversation: true,
    });
    expect(row()?.workspace_id).toBeTruthy();
    expect(markers()).toBe(1);
  });

  it('names a workspace that already exists right away', async () => {
    expect((await create(inRepository)).success).toBe(true);
    expect(snapshot().tasks['task-1']?.workspaceId).toBe('repo-1');
    expect(markers()).toBe(0);
  });

  it('accepts a row the host sync delivered first', async () => {
    const createRecord = shared.gateway.createTask;
    shared.gateway.createTask = async (host, input) => {
      const created = await createRecord(host, input);
      fixture.sqlite.exec(
        `INSERT INTO tasks (id, project_id, name, status) VALUES ('task-1', 'project-1', 'Task', 'in_progress')`
      );
      return created;
    };
    expect((await create()).success).toBe(true);
    expect(row()?.workspace_id).toBeTruthy();
  });

  it('creates nothing while the host is offline', async () => {
    shared.gateway.setMode(shared.host, 'unreachable');
    expect(await create()).toMatchObject({
      success: false,
      error: { type: 'shared-host-unreachable' },
    });
    expect(row()).toBeUndefined();
    expect(hostConversations.create).not.toHaveBeenCalled();
  });

  it('removes the host conversation when the catalog refuses the task', async () => {
    shared.gateway.failNext({ type: 'rejected', message: 'no' });
    expect((await create()).success).toBe(false);
    expect(hostConversations.delete).toHaveBeenCalledWith({ conversationId: 'conv-1' });
    expect(row()).toBeUndefined();
  });

  it('takes the host record back when the local insert fails', async () => {
    fixture.sqlite.exec(
      `CREATE TRIGGER refuse BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END`
    );
    await expect(create()).rejects.toThrow('disk full');
    expect(snapshot().tasks['task-1']).toBeUndefined();
    expect(snapshot().conversationLinks['conv-1']).toBeUndefined();
    expect(hostConversations.delete).toHaveBeenCalledWith({ conversationId: 'conv-1' });
    expect(workspaceRegistry.createWorktree).not.toHaveBeenCalled();
  });

  it('keeps the conversation when the failed task cannot be taken back', async () => {
    fixture.sqlite.exec(
      `CREATE TRIGGER refuse BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END`
    );
    const remove = shared.gateway.remove;
    shared.gateway.remove = async () => err({ type: 'host-unreachable' });
    await expect(create()).rejects.toThrow('disk full');
    shared.gateway.remove = remove;
    expect(snapshot().tasks['task-1']).toBeDefined();
    expect(hostConversations.delete).not.toHaveBeenCalled();
  });

  describe('when the answer of the host is lost', () => {
    const loseAnswer = () => {
      const createRecord = shared.gateway.createTask;
      shared.gateway.createTask = async (host, input) => {
        shared.gateway.createTask = createRecord;
        await createRecord(host, input);
        return err({ type: 'host-unreachable' });
      };
    };
    /** What the host tells this computer once it is connected again. */
    const sync = () => {
      for (const { id, projectId, name, status, workspaceId } of Object.values(snapshot().tasks)) {
        fixture.db
          .insert(tasks)
          .values({ id, projectId, name, status, workspaceId })
          .onConflictDoNothing()
          .run();
      }
      appDbPokes.tasks.poke({});
    };
    /** A new instance knows only what the database does, as after a restart. */
    const restart = () => {
      stop = new WorkspaceLinkPublisher({ db: fixture.db, catalogs: shared.catalogs }).start();
    };
    let stop = () => {};
    afterEach(() => stop());
    const deleteWorktree = vi.fn(async () => ok<void>());
    const deleteIt = () =>
      deleteTask(
        {
          db: fixture.db,
          catalogs: shared.catalogs,
          runtimes: { client: async () => ok({ workspaceRegistry: { deleteWorktree } }) } as never,
          sessionCleanup: {
            resolve: async () => ({
              acpConversationIds: [],
              tuiConversationIds: [],
              terminalSessionIds: [],
              tmuxSessionIdentities: [],
            }),
            killAcp: async () => {},
            killTerminals: async () => {},
          },
          getMementosRuntimeClient: async () =>
            ({ deleteBySubject: async () => ok(undefined) }) as never,
          telemetry: { capture: vi.fn() },
          evictFileSearchRoot: vi.fn(),
        },
        { taskId: 'task-1', deleteWorktree: true }
      );

    it('says that the task may exist, and undoes nothing', async () => {
      loseAnswer();
      expect(await create()).toMatchObject({
        success: false,
        error: {
          type: 'shared-host-unreachable',
          message: expect.stringMatching(/may have been created.*reconnects.*before you try again/),
        },
      });
      expect(snapshot().tasks['task-1']).toBeDefined();
      expect(hostConversations.delete).not.toHaveBeenCalled();
      expect(row()).toBeUndefined();
    });

    it('gives the task its worktree when it arrives, so that it can be opened', async () => {
      loseAnswer();
      await create();
      restart();
      sync();
      const workspaceId = row()?.workspace_id;
      expect(workspaceId).toBeTruthy();
      // What opening the task creates the worktree from, where the conversation expects it.
      expect(createWorkspaceRegistry(fixture.db).getLive(workspaceId!)).toMatchObject({
        config: worktree,
        path: (hostConversations.create.mock.calls[0]![0] as { workspacePath: string })
          .workspacePath,
      });
      expect(snapshot().tasks['task-1']?.workspaceId).toBeNull();

      fixture.sqlite
        .prepare(`UPDATE workspaces SET observed_status = 'present' WHERE id = ?`)
        .run(workspaceId);
      appDbPokes.workspaces.poke({});
      await vi.waitFor(() => expect(snapshot().tasks['task-1']?.workspaceId).toBe(workspaceId));
      await vi.waitFor(() => expect(markers()).toBe(0));
    });

    it('also does so when the task arrived while the app was closed', async () => {
      loseAnswer();
      await create();
      sync();
      expect(row()?.workspace_id).toBeNull();
      restart();
      expect(row()?.workspace_id).toBeTruthy();
    });

    it('leaves a task alone that has a workspace by then', async () => {
      loseAnswer();
      await create();
      await shared.gateway.updateTask(shared.host, {
        id: 'task-1',
        patch: { workspaceId: 'repo-1' },
      });
      restart();
      sync();
      expect(row()?.workspace_id).toBe('repo-1');
      expect(markers()).toBe(0);
    });

    it('needs no worktree for a task in the repository', async () => {
      loseAnswer();
      await create(inRepository);
      expect(markers()).toBe(0);
      sync();
      expect(row()?.workspace_id).toBe('repo-1');
    });

    it('lets the user delete the task that arrived', async () => {
      loseAnswer();
      await create();
      restart();
      sync();
      expect((await deleteIt()).success).toBe(true);
      expect(row()).toBeUndefined();
      expect(snapshot().tasks['task-1']).toBeUndefined();
    });
  });

  it('keeps the task local when the server has no catalog', async () => {
    shared.gateway.setMode(shared.host, 'unsupported');
    expect((await create()).success).toBe(true);
    expect(snapshot().tasks['task-1']).toBeUndefined();
    expect(markers()).toBe(0);
  });
});

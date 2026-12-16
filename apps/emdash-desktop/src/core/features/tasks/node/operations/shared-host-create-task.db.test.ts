import { err, ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import type { CreateTaskParams } from '@core/primitives/tasks/api';
import { tasks, terminals } from '@core/services/app-db/node/schema';
import { UnconfirmedTasks } from '../unconfirmed-tasks';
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
    const sync = (options: { conversation?: boolean } = {}) => {
      const registry = createConversationRegistry(fixture.db);
      if (options.conversation !== false && !registry.getLive('conv-1')) {
        registry.adopt({
          id: 'conv-1',
          title: '',
          provider: 'claude',
          type: 'acp',
          location: 'remote',
          sshConnectionId: 'zephyr',
          workspacePath: '/worktrees/x',
          lastObservedAt: '2026-01-01T00:00:00.000Z',
          observedStatus: 'present',
        });
      }
      for (const { id, projectId, name, status, workspaceId } of Object.values(snapshot().tasks)) {
        fixture.db
          .insert(tasks)
          .values({ id, projectId, name, status, workspaceId })
          .onConflictDoNothing()
          .run();
      }
      for (const { id, projectId, taskId, name } of Object.values(snapshot().terminals)) {
        fixture.db
          .insert(terminals)
          .values({ id, projectId, taskId, name })
          .onConflictDoNothing()
          .run();
      }
      if (registry.getLive('conv-1')) {
        registry.annotate('conv-1', { projectId: 'project-1', taskId: 'task-1' });
      }
    };
    /** A new instance knows only what the database does, as after a restart. */
    const cleanUp = () =>
      new UnconfirmedTasks({
        db: fixture.db,
        catalogs: shared.catalogs,
        deleteTask: (input) =>
          deleteTask(
            {
              db: fixture.db,
              catalogs: shared.catalogs,
              runtimes: { client: vi.fn() } as never,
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
            input
          ),
      }).run();

    beforeEach(async () => {
      loseAnswer();
      expect(await create()).toMatchObject({
        success: false,
        error: { type: 'shared-host-unreachable' },
      });
      expect(snapshot().tasks['task-1']).toBeDefined();
      expect(markers()).toBe(1);
    });

    it('takes the task back for everyone once the host is here again', async () => {
      shared.gateway.setMode(shared.host, 'unreachable');
      await cleanUp();
      expect(markers()).toBe(1);

      shared.gateway.setMode(shared.host, 'shared');
      sync();
      await cleanUp();
      expect(snapshot().tasks['task-1']).toBeUndefined();
      expect(row()).toBeUndefined();
      expect(
        fixture.sqlite.prepare(`SELECT deletion_tombstone AS t FROM conversations`).get()
      ).toEqual({ t: expect.any(String) });
      expect(markers()).toBe(0);
    });

    it('waits until it can see what others added', async () => {
      await cleanUp();
      sync({ conversation: false });
      await cleanUp();
      expect(snapshot().tasks['task-1']).toBeDefined();
      expect(markers()).toBe(1);
    });

    it.each([
      [
        'renamed',
        () => shared.gateway.updateTask(shared.host, { id: 'task-1', patch: { name: 'Mine' } }),
      ],
      [
        'given a terminal',
        () =>
          shared.gateway.createTerminal(shared.host, {
            id: 'terminal-1',
            createdAt: 1,
            projectId: 'project-1',
            taskId: 'task-1',
            name: 'Terminal 1',
            shellId: 'system',
          }),
      ],
      [
        'talked to',
        async () => {
          sync();
          fixture.sqlite.exec(`UPDATE conversations SET last_session_activity_at = '2026-01-02'`);
        },
      ],
      [
        'opened here',
        async () => {
          sync();
          fixture.sqlite.exec(`UPDATE tasks SET last_interacted_at = '2026-01-02'`);
        },
      ],
    ])('keeps a task that was %s meanwhile', async (_use, use) => {
      await use();
      sync();
      await cleanUp();
      expect(snapshot().tasks['task-1']).toBeDefined();
      expect(row()).toBeDefined();
      expect(markers()).toBe(0);
    });
  });

  it('leaves nothing to clean up when the request never arrived', async () => {
    shared.gateway.failNext({ type: 'host-unreachable' });
    expect((await create()).success).toBe(false);
    expect(markers()).toBe(1);
    const deleteTask = vi.fn();
    await new UnconfirmedTasks({ db: fixture.db, catalogs: shared.catalogs, deleteTask }).run();
    expect(deleteTask).not.toHaveBeenCalled();
    expect(markers()).toBe(0);
  });

  it('never takes back a task that is still being created', async () => {
    const createRecord = shared.gateway.createTask;
    const deleteTask = vi.fn();
    const unconfirmed = new UnconfirmedTasks({
      db: fixture.db,
      catalogs: shared.catalogs,
      deleteTask,
    });
    shared.gateway.createTask = async (host, input) => {
      const created = await createRecord(host, input);
      await unconfirmed.run();
      return created;
    };
    expect((await create()).success).toBe(true);
    expect(deleteTask).not.toHaveBeenCalled();
    expect(snapshot().tasks['task-1']).toBeDefined();
  });

  it('keeps the task local when the server has no catalog', async () => {
    shared.gateway.setMode(shared.host, 'unsupported');
    expect((await create()).success).toBe(true);
    expect(snapshot().tasks['task-1']).toBeUndefined();
    expect(markers()).toBe(0);
  });
});

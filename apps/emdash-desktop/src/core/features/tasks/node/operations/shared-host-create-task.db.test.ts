import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import type { CreateTaskParams } from '@core/primitives/tasks/api';
import { createTask } from './createTask';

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

  it('keeps the task local when the server has no catalog', async () => {
    shared.gateway.setMode(shared.host, 'unsupported');
    expect((await create()).success).toBe(true);
    expect(snapshot().tasks['task-1']).toBeUndefined();
    expect(markers()).toBe(0);
  });
});

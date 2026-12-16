import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { seedSharedHost } from '@tooling/utils/shared-host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { createProject } from './create-project';
import { deleteProject, type ProjectDeletionDependencies } from './deleteProject';
import { hideProject } from './hide-project';
import { initializeRepository } from './initialize-repository';
import { renameProject } from './renameProject';

describe('projects on a shared host', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let shared: Awaited<ReturnType<typeof seedSharedHost>>;
  let hidden: Set<string>;
  const invalidate = vi.fn(async () => {});

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = await openFixture('empty');
    shared = await seedSharedHost(fixture);
    hidden = new Set();
  });
  afterEach(() => fixture.close());

  const project = (id: string) =>
    fixture.sqlite
      .prepare(`SELECT name, deleted_at AS deletedAt FROM projects WHERE id = ?`)
      .get(id) as { name: string; deletedAt: string | null } | undefined;
  const record = (id: string) => shared.gateway.snapshot(shared.host).projects[id];
  const offline = { success: false, error: { type: 'shared-host-unreachable' } };
  const hostCatalog = {
    isHidden: (id: string) => hidden.has(id),
    hideProject: async (id: string) => {
      hidden.add(id);
      fixture.sqlite.prepare(`UPDATE projects SET deleted_at = 'now' WHERE id = ?`).run(id);
      return ok<void>();
    },
    unhideProject: async (id: string) => {
      hidden.delete(id);
      fixture.sqlite.prepare(`UPDATE projects SET deleted_at = NULL WHERE id = ?`).run(id);
      return ok<void>();
    },
  };

  describe('adding', () => {
    const ensureRepository = vi.fn(async () =>
      ok({ rootPath: hostPathFromNative('/new'), baseRef: 'main' })
    );
    /** The host knows one workspace per path, whichever computer asks. */
    function add(repositoryWorkspaceId = 'repo-2') {
      return createProject(
        {
          db: fixture.db,
          catalogs: shared.catalogs,
          hostCatalog,
          runtimes: {
            client: async () =>
              ok({
                files: { fs: { stat: async () => ok({ type: 'directory' }) } },
                git: { ensureRepository },
                workspaceRegistry: {
                  createWorkspace: async () => ok(repositoryRecord(repositoryWorkspaceId)),
                },
              }),
          } as never,
        },
        { type: 'ssh', id: 'mine', name: 'Mine', path: '/new', connectionId: 'zephyr' }
      );
    }

    it('records the project on the host', async () => {
      expect(await add()).toMatchObject({ success: true, data: { id: 'mine' } });
      expect(record('mine')).toMatchObject({ name: 'Mine', repositoryWorkspaceId: 'repo-2' });
      expect(project('mine')).toBeDefined();
    });

    it('adopts the project another computer already has for the repository', async () => {
      await shared.gateway.createProject(shared.host, {
        id: 'theirs',
        createdAt: 1,
        repositoryWorkspaceId: 'repo-2',
        name: 'Theirs',
      });
      expect(await add()).toMatchObject({ success: true, data: { id: 'theirs', name: 'Theirs' } });
      expect(project('mine')).toBeUndefined();
    });

    it('accepts a row the host sync delivered first', async () => {
      const createRecord = shared.gateway.createProject;
      shared.gateway.createProject = async (host, input) => {
        fixture.sqlite.exec(`
          INSERT INTO workspaces (id, type, kind, location, ssh_connection_id, path)
            VALUES ('repo-2', 'project-ssh', 'repository', 'remote', 'zephyr', '/new');
          INSERT INTO projects (id, name, repository_workspace_id)
            VALUES ('mine', 'Mine', 'repo-2');`);
        return createRecord(host, input);
      };
      expect(await add()).toMatchObject({ success: true, data: { id: 'mine', baseRef: 'main' } });
    });

    it('shows a project that was removed from this computer', async () => {
      await hostCatalog.hideProject('project-1');
      expect(await add('repo-1')).toMatchObject({ success: true, data: { id: 'project-1' } });
      expect(project('project-1')?.deletedAt).toBeNull();
    });

    it('still refuses a repository that is already open here', async () => {
      expect(await add('repo-1')).toMatchObject({
        success: false,
        error: { message: 'A project already exists at this path' },
      });
    });

    it('takes back its own host record when the local insert fails', async () => {
      fixture.sqlite.exec(
        `CREATE TRIGGER refuse BEFORE INSERT ON projects BEGIN SELECT RAISE(ABORT, 'full'); END`
      );
      await expect(add()).rejects.toThrow();
      expect(record('mine')).toBeUndefined();
    });

    it('changes nothing while the host is offline', async () => {
      shared.gateway.setMode(shared.host, 'unreachable');
      expect(await add()).toMatchObject(offline);
      expect(ensureRepository).not.toHaveBeenCalled();
      expect(project('mine')).toBeUndefined();
    });

    it('stays local when the server has no catalog', async () => {
      shared.gateway.setMode(shared.host, 'unsupported');
      expect(await add()).toMatchObject({ success: true });
      expect(record('mine')).toBeUndefined();
    });
  });

  it('renames on the host first, and refuses while offline', async () => {
    await renameProject(fixture.db, shared.catalogs, 'project-1', ' New ');
    expect(record('project-1')?.name).toBe('New');
    expect(project('project-1')?.name).toBe('New');

    shared.gateway.setMode(shared.host, 'unreachable');
    await expect(renameProject(fixture.db, shared.catalogs, 'project-1', 'Other')).rejects.toThrow(
      'Zephyr is offline'
    );
    expect(project('project-1')?.name).toBe('New');
  });

  it('will not move a project to another repository', async () => {
    const result = await initializeRepository(
      {
        db: fixture.db,
        catalogs: shared.catalogs,
        projects: { invalidate },
        runtimes: {
          client: async () =>
            ok({
              git: {
                ensureRepository: async () =>
                  ok({ rootPath: hostPathFromNative('/repo'), baseRef: 'main' }),
              },
              workspaceRegistry: { createWorkspace: async () => ok(repositoryRecord('repo-2')) },
            }),
        } as never,
      },
      'project-1'
    );
    expect(result.success).toBe(false);
  });

  describe('removing', () => {
    const killAcp = vi.fn(async () => {});
    const resolveSessions = vi.fn(async () => ({
      acpConversationIds: ['chat-1'],
      tuiConversationIds: [],
      terminalSessionIds: [],
      tmuxSessionIdentities: [],
    }));
    const deleteWorktree = vi.fn(async () => ok<void>());
    const remove = () =>
      deleteProject(
        {
          db: fixture.db,
          catalogs: shared.catalogs,
          runtimes: {
            client: async () => ok({ workspaceRegistry: { deleteWorktree } }),
          },
          automations: { removeProjectDeployments: vi.fn(async () => {}) },
          getMementosRuntimeClient: async () => ({
            deleteBySubject: async () => ok(),
            deleteOrphans: async () => ok(),
          }),
          logger: { warn: vi.fn() },
          projects: { invalidate },
          pullRequests: { deleteProjectData: async () => {} },
          sessionCleanup: {
            resolve: resolveSessions,
            killAcp,
            killTerminals: vi.fn(async () => {}),
          },
          telemetry: { capture: vi.fn() },
        } as unknown as ProjectDeletionDependencies,
        'project-1'
      );

    beforeEach(async () => {
      shared.seedWorktree('ws-1', { owned: false });
      await shared.seedTask('task-1', 'ws-1');
    });

    it('deletes it for everyone, with worktrees another computer created', async () => {
      expect(await remove()).toMatchObject({ success: true });
      expect(record('project-1')).toBeUndefined();
      expect(shared.gateway.snapshot(shared.host).tasks).toEqual({});
      expect(project('project-1')).toBeUndefined();
      expect(killAcp).toHaveBeenCalledOnce();
      expect(deleteWorktree).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-1' }));
    });

    it('stops sessions after the host agrees, even once its sync has deleted their rows', async () => {
      const removeRecord = shared.gateway.remove;
      shared.gateway.remove = async (host, input) => {
        expect(resolveSessions).toHaveBeenCalledOnce();
        expect(killAcp).not.toHaveBeenCalled();
        fixture.sqlite.exec(`DELETE FROM tasks; DELETE FROM projects WHERE id = 'project-1';`);
        return removeRecord(host, input);
      };
      expect(await remove()).toMatchObject({ success: true });
      expect(killAcp).toHaveBeenCalledOnce();
      expect(deleteWorktree).toHaveBeenCalledOnce();
    });

    it('keeps the project when the host refuses', async () => {
      shared.gateway.failNext({ type: 'rejected', message: 'No' });
      expect(await remove()).toMatchObject({ success: false, error: { message: 'No' } });
      expect(project('project-1')?.deletedAt).toBeNull();
      expect(killAcp).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(deleteWorktree).not.toHaveBeenCalled();
    });

    it('keeps everything while the host is offline', async () => {
      shared.gateway.setMode(shared.host, 'unreachable');
      expect(await remove()).toMatchObject(offline);
      expect(project('project-1')?.deletedAt).toBeNull();
      expect(invalidate).not.toHaveBeenCalled();
      expect(killAcp).not.toHaveBeenCalled();
      expect(deleteWorktree).not.toHaveBeenCalled();
    });

    it('removes it from this computer only, even offline', async () => {
      shared.gateway.setMode(shared.host, 'unreachable');
      const result = await hideProject(
        { db: fixture.db, hostCatalog, projects: { invalidate } },
        'project-1'
      );
      expect(result.success).toBe(true);
      expect(record('project-1')).toBeDefined();
      expect(killAcp).not.toHaveBeenCalled();
      expect(invalidate).toHaveBeenCalledOnce();
    });
  });
});

function repositoryRecord(id: string): WorkspaceRecord {
  return {
    id,
    kind: 'repository',
    path: id === 'repo-1' ? '/repo' : '/new',
    parentId: null,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastObservedAt: 1,
    config: null,
    runtime: null,
  };
}

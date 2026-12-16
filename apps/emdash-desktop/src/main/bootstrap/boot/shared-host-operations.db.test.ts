import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { err, ok } from '@emdash/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogProject,
  catalogTask,
  createCatalogHarness,
  HOST,
  type CatalogHarness,
} from '@core/features/host-catalog/node/testing/catalog-harness';
import { resolveProjectEffectiveSettings } from '@core/features/projects/api/node/settings/effective-settings';
import {
  createSharedCatalogResolver,
  type SharedCatalogResolver,
} from '@core/features/projects/api/node/shared-catalog';
import { createProject } from '@core/features/projects/node/operations/create-project';
import {
  deleteProject,
  type ProjectDeletionDependencies,
} from '@core/features/projects/node/operations/deleteProject';
import { getProjectById } from '@core/features/projects/node/operations/getProjects';
import { hideProject } from '@core/features/projects/node/operations/hide-project';
import { renameProject } from '@core/features/projects/node/operations/renameProject';
import { ProjectSettingsRepository } from '@core/features/projects/node/settings/project-settings-storage';
import { HostProjectSettingsProvider } from '@core/features/projects/node/settings/providers/host-project-settings-provider';
import { archiveTask } from '@core/features/tasks/node/operations/archiveTask';
import { deleteTask } from '@core/features/tasks/node/operations/deleteTask';
import { renameTask } from '@core/features/tasks/node/operations/renameTask';
import { setTaskPinned } from '@core/features/tasks/node/operations/setTaskPinned';
import { updateTaskStatus } from '@core/features/tasks/node/operations/updateTaskStatus';
import { createTerminalsWireController } from '@core/features/terminals/node/wire-controller';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import type { RepoFacts } from '@core/primitives/project-settings/api';
import { filesClientScope } from '@core/services/runtime-broker/node/files';

/** The operations, the desktop's host catalog and a catalog host, over a test wire. */
describe('shared-host operations with the real host catalog', () => {
  let h: CatalogHarness;
  let catalogs: SharedCatalogResolver;
  const projects = { invalidate: vi.fn(async () => {}) };

  beforeEach(async () => {
    h = await createCatalogHarness();
    catalogs = createSharedCatalogResolver({ db: h.db, gateway: h.service.gateway });
  });
  afterEach(() => h.dispose());

  const add = (id: string) =>
    createProject(
      {
        db: h.db,
        catalogs,
        hostCatalog: h.service,
        runtimes: {
          client: async () =>
            ok({
              files: { fs: { stat: async () => ok({ type: 'directory' }) } },
              git: {
                ensureRepository: async () =>
                  ok({ rootPath: hostPathFromNative('/repos/ws-p1'), baseRef: 'main' }),
              },
              workspaceRegistry: { createWorkspace: async () => ok(repositoryRecord()) },
            }),
        } as never,
      },
      { type: 'ssh', id, name: 'Mine', path: '/repos/ws-p1', connectionId: 'ssh-1' }
    );

  const projectDeletion = (
    over: { killAcp?: () => Promise<void>; online?: boolean } = {}
  ): ProjectDeletionDependencies =>
    ({
      db: h.db,
      catalogs,
      projects,
      runtimes: {
        client: async () =>
          over.online === false
            ? err({ type: 'unavailable', message: 'offline' })
            : ok({ workspaceRegistry: {} }),
      },
      automations: { removeProjectDeployments: async () => {} },
      getMementosRuntimeClient: async () => ({
        deleteBySubject: async () => ok(),
        deleteOrphans: async () => ok(),
      }),
      logger: { warn: vi.fn() },
      pullRequests: { deleteProjectData: async () => {} },
      sessionCleanup: {
        resolve: async () => ({
          acpConversationIds: ['chat'],
          tuiConversationIds: [],
          terminalSessionIds: [],
          tmuxSessionIdentities: [],
        }),
        killAcp: over.killAcp ?? (async () => {}),
        killTerminals: async () => {},
      },
      telemetry: { capture: vi.fn() },
    }) as unknown as ProjectDeletionDependencies;

  it('adds a project, and another computer sees a later rename', async () => {
    await h.service.attachHost(HOST);
    expect(await add('mine')).toMatchObject({ success: true, data: { id: 'mine' } });
    await renameProject(h.db, catalogs, 'mine', 'Renamed');

    expect((await h.snapshot()).projects['mine']?.name).toBe('Renamed');
    expect(h.ids('projects')).toEqual(['mine']);
    expect(h.errors).toEqual([]);
  });

  it('removes a project here only, then shows it again with its tasks', async () => {
    h.addWorkspace('ws-p1');
    h.runtime.createProject(catalogProject('p1'));
    h.runtime.createTask(catalogTask('t1', 'p1'));
    await h.service.attachHost(HOST);

    const hidden = await hideProject({ db: h.db, hostCatalog: h.service, projects }, 'p1');
    expect(hidden.success).toBe(true);
    expect(Object.keys((await h.snapshot()).projects)).toEqual(['p1']);

    expect(await add('another-id')).toMatchObject({ success: true, data: { id: 'p1' } });
    expect(h.ids('projects')).toEqual(['p1']);
    expect(h.ids('tasks')).toEqual(['t1']);
  });

  it('finds the base branch of another computer’s project in the host’s repository', async () => {
    h.addWorkspace('ws-p1');
    h.runtime.createProject(catalogProject('p1'));
    await h.service.attachHost(HOST);
    const project = await getProjectById(h.db, 'p1');
    expect(project).toMatchObject({ type: 'ssh', baseRef: null });

    const unused = async () => err({ message: 'unused' });
    const settings = new HostProjectSettingsProvider(
      'p1',
      '/repos/ws-p1',
      project?.baseRef ?? null,
      filesClientScope(
        { fs: { exists: async () => ok({ exists: false }), readText: unused } } as never,
        '/repos/ws-p1'
      ),
      {
        storage: new ProjectSettingsRepository(h.db),
        placementContext: async () => ({
          hostWorktreeRoot: null,
          builtInWorktreeRoot: '/home/u/worktrees',
          homeDirectory: '/home/u',
          hostTmux: null,
          appDefaultTmux: false,
        }),
        worktreeDirectoryFileSystem: { mkdir: unused, realPath: unused },
      }
    );
    await settings.ensure();
    const resolve = (facts: RepoFacts) =>
      resolveProjectEffectiveSettings({
        settings,
        repoFacts: { get: async () => facts, dispose: async () => {} },
      });

    const remote = { name: 'origin', host: 'github.com', headBranch: 'release', branches: [] };
    const hosted = await resolve({
      remotes: [{ ...remote, branches: ['main', 'release'] }],
      localBranches: ['main'],
    });
    expect(hosted.defaultBranch.value).toEqual({ remote: 'origin', branch: 'release' });
    const localOnly = await resolve({ remotes: [], localBranches: ['master', 'topic'] });
    expect(localOnly.defaultBranch.value).toEqual({ remote: null, branch: 'master' });
  });

  it('deletes a project for everyone and stops its sessions', async () => {
    h.addProject('p1');
    h.addTask('t1', 'p1');
    await h.service.attachHost(HOST);
    const killAcp = vi.fn(async () => {});

    const result = await deleteProject(projectDeletion({ killAcp }), 'p1');

    expect(result.success).toBe(true);
    expect(killAcp).toHaveBeenCalledOnce();
    expect(await h.snapshot()).toMatchObject({ projects: {}, tasks: {} });
    expect(h.ids('projects')).toEqual([]);
    expect(h.ids('tasks')).toEqual([]);
  });

  it('changes nothing after the connection drops', async () => {
    h.addProject('p1');
    h.addTask('t1', 'p1');
    await h.service.attachHost(HOST);
    h.host.agreedMinor = undefined;

    const result = await updateTaskStatus(h.db, catalogs, 't1', 'done', {
      capture: vi.fn(),
    });

    expect(result).toMatchObject({ success: false, error: { type: 'shared-host-unreachable' } });
    expect(h.row('tasks', 't1')?.status).toBe('in_progress');
  });

  describe('changes made offline before the host was ever shared', () => {
    const telemetry = { capture: vi.fn() };

    beforeEach(() => {
      h.addProject('mine', 'ws-p1');
      for (const id of ['edited', 'archived', 'deleted']) {
        h.addTask(id, 'mine');
        h.addTerminal(`${id}-sh`, id, 'mine');
        h.addConversation(`${id}-chat`, id, 'mine');
      }
      h.host.agreedMinor = undefined;
    });

    const terminals = () =>
      createTerminalsWireController({
        db: h.db,
        catalogs,
        logger: { warn: vi.fn() },
        projects: { requireAttached: () => ok({}) },
        settings: { get: async () => ({ defaultShell: 'system' }) },
        telemetry,
        terminalShell: { getColorEnv: async () => ({}) },
        sessionLaunchContexts: {
          resolve: async () => ok({ workspace: workspaceIdentity, tmux: true, env: {} }),
        },
        resolveSessionGitCredentials: async () => undefined,
        runtimes: {
          client: async () =>
            ok({ terminals: { start: async () => ok(), kill: async () => ok() } }),
        },
        workspaceIdentity: { resolve: async () => workspaceIdentity },
      } as never);

    async function change(): Promise<void> {
      const { db } = h;
      const sessions = {
        forceRemoveTask: async () => {},
        teardownTask: async () => ok<void>(),
        stopUnloadedTask: async () => {},
      };
      const results = [
        await renameTask(db, catalogs, 'mine', 'edited', 'New name'),
        await updateTaskStatus(db, catalogs, 'edited', 'done', telemetry),
        await setTaskPinned(db, catalogs, 'edited', true),
        await archiveTask(db, catalogs, sessions, 'mine', 'archived', telemetry),
        await deleteTask(projectDeletion({ online: false }) as never, { taskId: 'deleted' }),
        await terminals().call('create', {
          id: 'created-sh',
          projectId: 'mine',
          taskId: 'edited',
          name: 'Created',
        }),
        await terminals().call('rename', { terminalId: 'archived-sh', name: 'Renamed' }),
        await terminals().call('delete', {
          projectId: 'mine',
          taskId: 'edited',
          terminalId: 'edited-sh',
        }),
      ];
      expect(results.map((result) => (result as { success: boolean }).success)).toEqual(
        results.map(() => true)
      );
      h.addTask('created', 'mine');
    }

    function expectChanges(
      snapshot: Awaited<ReturnType<CatalogHarness['snapshot']>>,
      project: string
    ) {
      expect(snapshot.tasks['edited']).toMatchObject({
        projectId: project,
        name: 'New name',
        status: 'done',
        isPinned: true,
      });
      expect(snapshot.tasks['archived']).toMatchObject({
        projectId: project,
        archivedAt: expect.any(Number),
      });
      expect(snapshot.tasks['created']).toMatchObject({ projectId: project });
      expect(snapshot.tasks['deleted']).toBeUndefined();
      expect(Object.keys(snapshot.terminals).sort()).toEqual(['archived-sh', 'created-sh']);
      expect(snapshot.terminals['archived-sh']?.name).toBe('Renamed');
      expect(Object.keys(snapshot.conversationLinks).sort()).toEqual([
        'archived-chat',
        'edited-chat',
      ]);

      expect(h.row('tasks', 'edited')).toMatchObject({
        project_id: project,
        name: 'New name',
        status: 'done',
        is_pinned: 1,
      });
      expect(h.row('tasks', 'archived')?.archived_at).not.toBeNull();
      expect(h.ids('terminals')).toEqual(['archived-sh', 'created-sh']);
      expect(h.errors).toEqual([]);
    }

    it('reach the host when it turns out to be shared', async () => {
      await change();
      h.host.agreedMinor = 1;
      await h.service.attachHost(HOST);

      expectChanges(await h.snapshot(), 'mine');
      expect(h.ids('projects')).toEqual(['mine']);
      expect(h.ids('tasks')).toEqual(['archived', 'created', 'edited']);
      // Its conversation goes with it: still marked for deletion, and offered to nobody.
      expect(h.row('conversations', 'deleted-chat')?.deletion_tombstone).not.toBeNull();
    });

    it('join the project another computer already shared', async () => {
      h.runtime.createProject(catalogProject('theirs', 'ws-p1'));
      h.runtime.createTask(catalogTask('their-task', 'theirs'));
      await change();
      h.host.agreedMinor = 1;
      await h.service.attachHost(HOST);

      expectChanges(await h.snapshot(), 'theirs');
      expect(h.ids('projects')).toEqual(['theirs']);
      expect(h.ids('tasks')).toEqual(['archived', 'created', 'edited', 'their-task']);
    });

    it('keep a deleted project deleted', async () => {
      expect((await deleteProject(projectDeletion({ online: false }), 'mine')).success).toBe(true);
      h.host.agreedMinor = 1;
      await h.service.attachHost(HOST);

      expect(await h.snapshot()).toMatchObject({ projects: {}, tasks: {}, terminals: {} });
      expect(h.ids('projects')).toEqual([]);
      expect(h.ids('tasks')).toEqual([]);
    });

    it('never delete another computer’s project for the same repository', async () => {
      h.addWorkspace('my-worktree');
      h.run(
        `UPDATE workspaces SET kind = 'worktree', config = ? WHERE id = 'my-worktree'`,
        JSON.stringify({
          version: '2',
          git: {
            kind: 'create-branch',
            branchName: 'b',
            fromBranch: { type: 'local', branch: 'main' },
          },
          workspace: { kind: 'new-worktree' },
        })
      );
      h.run(`UPDATE tasks SET workspace_id = 'my-worktree' WHERE id = 'edited'`);
      h.runtime.createProject(catalogProject('theirs', 'ws-p1'));
      h.runtime.createTask(catalogTask('their-task', 'theirs'));
      expect((await deleteProject(projectDeletion({ online: false }), 'mine')).success).toBe(true);
      expect(h.row('workspaces', 'ws-p1')?.untracked_at).not.toBeNull();
      h.host.agreedMinor = 1;
      await h.service.attachHost(HOST);

      const snapshot = await h.snapshot();
      expect(Object.keys(snapshot.projects)).toEqual(['theirs']);
      expect(Object.keys(snapshot.tasks)).toEqual(['their-task']);
      expect(h.ids('projects')).toEqual(['theirs']);
      expect(h.ids('tasks')).toEqual(['their-task']);
      // Usable here: its repository is tracked again. Our own worktree still goes.
      expect(h.row('workspaces', 'ws-p1')).toMatchObject({
        untracked_at: null,
        deletion_tombstone: null,
      });
      expect(h.row('workspaces', 'my-worktree')?.deletion_tombstone).not.toBeNull();
    });

    it('are refused once the host may hold our rows, even if its answer was lost', async () => {
      const importBatch = h.runtime.importBatch;
      h.runtime.importBatch = (input) => {
        importBatch(input);
        throw new Error('connection lost');
      };
      h.host.agreedMinor = 1;
      await h.service.attachHost(HOST);
      h.service.detachHost(HOST);
      h.host.agreedMinor = undefined;

      expect(await renameTask(h.db, catalogs, 'mine', 'edited', 'New name')).toMatchObject({
        success: false,
        error: { type: 'shared-host-unreachable' },
      });
    });

    it('stay local on a server that never had a catalog', async () => {
      h.host.agreedMinor = 0;
      await h.service.attachHost(HOST);
      h.host.agreedMinor = undefined;
      await change();
      expect(h.row('tasks', 'edited')?.name).toBe('New name');
    });
  });
});

const workspaceIdentity = {
  projectId: 'mine',
  workspaceId: 'ws-p1',
  host: HOST,
  path: '/repos/ws-p1',
};

function repositoryRecord(): WorkspaceRecord {
  return {
    id: 'ws-p1',
    kind: 'repository',
    path: '/repos/ws-p1',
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

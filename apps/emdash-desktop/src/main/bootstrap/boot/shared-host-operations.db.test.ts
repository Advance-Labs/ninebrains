import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { ok } from '@emdash/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogProject,
  catalogTask,
  createCatalogHarness,
  HOST,
  type CatalogHarness,
} from '@core/features/host-catalog/node/testing/catalog-harness';
import {
  createSharedCatalogResolver,
  type SharedCatalogResolver,
} from '@core/features/projects/api/node/shared-catalog';
import { createProject } from '@core/features/projects/node/operations/create-project';
import {
  deleteProject,
  type ProjectDeletionDependencies,
} from '@core/features/projects/node/operations/deleteProject';
import { hideProject } from '@core/features/projects/node/operations/hide-project';
import { renameProject } from '@core/features/projects/node/operations/renameProject';
import { updateTaskStatus } from '@core/features/tasks/node/operations/updateTaskStatus';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';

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

  it('deletes a project for everyone and stops its sessions', async () => {
    h.addProject('p1');
    h.addTask('t1', 'p1');
    await h.service.attachHost(HOST);
    const killAcp = vi.fn(async () => {});

    const result = await deleteProject(
      {
        db: h.db,
        catalogs,
        projects,
        runtimes: { client: async () => ok({ workspaceRegistry: {} }) },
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
          killAcp,
          killTerminals: async () => {},
        },
        telemetry: { capture: vi.fn() },
      } as unknown as ProjectDeletionDependencies,
      'p1'
    );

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
});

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

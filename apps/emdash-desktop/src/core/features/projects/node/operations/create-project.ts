import { randomUUID } from 'node:crypto';
import type { HostRef } from '@emdash/core/primitives/host/api';
import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { err, ok } from '@emdash/shared';
import type { HostCatalog } from '@core/features/host-catalog/api/node/host-catalog';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import type { SharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import { fileKeyForAbsolutePath, hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import type { CreateProjectResult } from '@core/primitives/projects/api';
import type {
  CreateProjectParams,
  InspectProjectPathParams,
  ProjectPathInspection,
} from '@core/primitives/projects/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { fsErrorMessage } from '@core/services/runtime-broker/node/files';
import { ensureProjectRepository } from './create-project-utils';
import { projectFromRow } from './getProjects';
import { getProjectById, getProjectByPath } from './getProjects';
import { getProjectPathStatus } from './project-path-status';
import { findLinkedProject, registerRepositoryWorkspace } from './register-repository-workspace';

export type CreateProjectOnHostParams = {
  id?: string;
  path: string;
  name: string;
  initGitRepository?: boolean;
};

export type CreateProjectDependencies = {
  db: AppDb;
  catalogs: Pick<SharedCatalogResolver, 'forHost'>;
  hostCatalog: Pick<HostCatalog, 'isHidden' | 'unhideProject'>;
  runtimes: Pick<RuntimeBroker, 'client'>;
};

export async function createProject(
  dependencies: CreateProjectDependencies,
  params: CreateProjectParams
): Promise<CreateProjectResult> {
  const host = params.type === 'ssh' ? hostRef('remote', params.connectionId) : LOCAL_HOST_REF;
  return createProjectOnHost(dependencies, host, {
    id: params.id,
    name: params.name,
    path: params.path,
    initGitRepository: params.initGitRepository,
  });
}

export async function inspectProjectPath(
  dependencies: CreateProjectDependencies,
  params: InspectProjectPathParams
): Promise<ProjectPathInspection> {
  const host = params.type === 'ssh' ? hostRef('remote', params.connectionId) : LOCAL_HOST_REF;
  const [status, existingProject] = await Promise.all([
    getProjectPathStatus(dependencies, host, params.path),
    getProjectByPath(dependencies.db, host, params.path),
  ]);
  return { ...status, existingProject };
}

async function createProjectOnHost(
  dependencies: CreateProjectDependencies,
  host: HostRef,
  params: CreateProjectOnHostParams
): Promise<CreateProjectResult> {
  const runtime = await dependencies.runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  const catalog = await dependencies.catalogs.forHost(host);
  if (!catalog.success) return err(catalog.error);

  const pathEntry = await runtime.data.files.fs.stat(
    fileKeyForAbsolutePath(hostPathFromNative(params.path))
  );
  if (!pathEntry.success && pathEntry.error.type !== 'not-found') {
    return err({
      type: 'inspect-failed',
      path: params.path,
      message: fsErrorMessage(pathEntry.error),
    });
  }
  if (!pathEntry.success || pathEntry.data.type !== 'directory') {
    return err({
      type: 'invalid-directory',
      path: params.path,
      message: 'Invalid directory',
    });
  }

  const repositoryResult = await ensureProjectRepository(
    runtime.data.git,
    params.path,
    params.initGitRepository
  );
  if (
    !repositoryResult.success &&
    (repositoryResult.error.type !== 'not-repository' || params.initGitRepository)
  ) {
    return repositoryResult;
  }

  const gitInfo = repositoryResult.success
    ? repositoryResult.data
    : {
        rootPath: params.path,
        baseRef: null,
      };

  const proposedWorkspaceId = randomUUID();
  const registered = await runtime.data.workspaceRegistry.createWorkspace({
    workspaceId: proposedWorkspaceId,
    path: gitInfo.rootPath,
  });
  if (!registered.success) {
    return err({
      type: 'invalid-directory',
      path: gitInfo.rootPath,
      message: describeWorkspaceRegistrationError(registered.error),
    });
  }

  let identity = { id: params.id ?? randomUUID(), name: params.name };
  let createdOnHost = false;
  if (catalog.data && !findLinkedProject(dependencies.db, registered.data.id)) {
    // The host keeps one project per repository, so this can return another computer's project.
    const shared = await catalog.data.createProject({
      ...identity,
      createdAt: Date.now(),
      repositoryWorkspaceId: registered.data.id,
    });
    if (!shared.success) return err(shared.error);
    if (dependencies.hostCatalog.isHidden(shared.data.id)) {
      return showHiddenProject(dependencies, shared.data.id, registered.data.path);
    }
    createdOnHost = shared.data.id === identity.id;
    identity = { id: shared.data.id, name: shared.data.name };
  }
  const undoOnHost = async () => {
    if (createdOnHost) await catalog.data?.remove('project', identity.id);
  };

  let stored: ReturnType<typeof registerRepositoryWorkspace>;
  try {
    stored = registerRepositoryWorkspace(dependencies.db, {
      project: { ...identity, baseRef: gitInfo.baseRef },
      host,
      record: registered.data,
      mayBeMirrored: catalog.data !== null,
    });
  } catch (error) {
    await undoOnHost();
    throw error;
  }
  if (!stored.success) {
    await undoOnHost();
    return err({
      type: 'invalid-directory',
      path: registered.data.path,
      message:
        stored.error.type === 'project-already-linked'
          ? 'A project already exists at this path'
          : `Could not claim the project repository (${stored.error.type})`,
    });
  }
  const row = stored.data;
  const repositoryWorkspaceId = registered.data.id;

  const project = projectFromRow(row, {
    path: registered.data.path,
    location: host.type === 'remote' ? 'remote' : 'local',
    sshConnectionId: host.type === 'remote' ? host.id : null,
  });
  if (!project) {
    return err({
      type: 'invalid-directory',
      path: gitInfo.rootPath,
      message: 'Project repository path could not be resolved',
    });
  }
  project.repositoryWorkspaceId = repositoryWorkspaceId;

  projectEvents._emit('project:created', project);
  appDbPokes.projects.poke({ projectId: project.id });

  return ok(project);
}

async function showHiddenProject(
  dependencies: CreateProjectDependencies,
  projectId: string,
  path: string
): Promise<CreateProjectResult> {
  const shown = await dependencies.hostCatalog.unhideProject(projectId);
  const project = shown.success ? await getProjectById(dependencies.db, projectId) : undefined;
  return project
    ? ok(project)
    : err({ type: 'invalid-directory', path, message: 'The project could not be shown again' });
}

function describeWorkspaceRegistrationError(error: {
  type: string;
  path?: string;
  message?: string;
}): string {
  switch (error.type) {
    case 'path-not-found':
      return `Repository path not found: ${error.path ?? 'unknown path'}`;
    case 'inspect-failed':
    case 'immutable-field-mismatch':
      return error.message ?? `Could not register the project repository (${error.type})`;
    default:
      return `Could not register the project repository (${error.type})`;
  }
}

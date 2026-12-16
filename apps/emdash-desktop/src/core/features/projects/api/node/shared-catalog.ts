import { isLocalHostRef, sshConnectionIdOf, type HostRef } from '@emdash/core/primitives/host/api';
import type {
  CatalogConversationLink,
  CatalogKind,
  CatalogProject,
  CatalogTask,
  CreateProjectInput,
  CreateTaskInput,
  CreateTerminalInput,
  UpdateProjectInput,
  UpdateTaskInput,
  UpdateTerminalInput,
} from '@emdash/core/runtimes/catalog/api';
import { err, ok, type Result } from '@emdash/shared';
import { eq } from 'drizzle-orm';
import type {
  CatalogGateway,
  CatalogGatewayError,
  CatalogMode,
} from '@core/features/host-catalog/api/node/catalog-gateway';
import { operationHostRef } from '@core/features/workspaces/api/node/operation-host-ref';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import type { SharedHostWriteError } from '@core/primitives/shared-host/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, sshConnections } from '@core/services/app-db/node/schema';

type Write<T = void> = Promise<Result<T, SharedHostWriteError>>;

/** One shared host's catalog, with failures already worded for the user. */
export interface SharedHostCatalog {
  readonly host: HostRef;
  createProject(input: CreateProjectInput): Write<CatalogProject>;
  updateProject(id: string, patch: UpdateProjectInput['patch']): Write;
  createTask(input: CreateTaskInput): Write;
  updateTask(id: string, patch: UpdateTaskInput['patch']): Write;
  /** What the host has right now, which the rows mirrored here may not show yet. */
  readTask(id: string): Write<CatalogTask>;
  createTerminal(input: CreateTerminalInput): Write;
  updateTerminal(id: string, patch: UpdateTerminalInput['patch']): Write;
  linkConversation(link: CatalogConversationLink): Write;
  remove(kind: CatalogKind, id: string): Write;
}

/**
 * Decides who owns a project's shared data before every change to it.
 *
 * - `ok(null)`: this desktop owns it (local host, a server without a catalog, or an offline host
 *   that was never shared). Write the local row, as always.
 * - `ok(catalog)`: the host owns it. Write there first, then the local row.
 * - `err`: the host owns it and is not connected. Refuse; never write locally.
 */
export interface SharedCatalogResolver {
  forHost(host: HostRef): Promise<Result<SharedHostCatalog | null, SharedHostWriteError>>;
  /** An unknown project resolves to `null`, so callers report it the way they always have. */
  forProject(projectId: string): Promise<Result<SharedHostCatalog | null, SharedHostWriteError>>;
  modeForProject(projectId: string): Promise<CatalogMode>;
  modeForHost(host: HostRef): Promise<CatalogMode>;
}

export function createSharedCatalogResolver(dependencies: {
  db: Pick<AppDb, 'select'>;
  gateway: CatalogGateway;
}): SharedCatalogResolver {
  const { db, gateway } = dependencies;

  const modeForHost = async (host: HostRef): Promise<CatalogMode> =>
    isLocalHostRef(host) ? 'local' : gateway.modeFor(host);

  const projectHost = async (projectId: string): Promise<HostRef | null> => {
    const [row] = await db
      .select({ location: workspaces.location, sshConnectionId: workspaces.sshConnectionId })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.repositoryWorkspaceId))
      .where(eq(projects.id, projectId))
      .limit(1);
    // A remote row can lose its connection; then no host is left that could own the project.
    if (!row || (row.location === 'remote' && !row.sshConnectionId)) return null;
    return operationHostRef({ workspace: row });
  };

  const describe = async (
    host: HostRef,
    error: CatalogGatewayError
  ): Promise<SharedHostWriteError> => {
    switch (error.type) {
      case 'host-unreachable':
        return {
          type: 'shared-host-unreachable',
          message: `${await hostName(db, host)} is offline. Reconnect it and try again.`,
        };
      case 'already-deleted':
        return {
          type: 'shared-host-deleted',
          message: `This ${kindLabel(error.kind)} was already deleted on ${await hostName(db, host)}.`,
        };
      case 'not-found':
        return {
          type: 'shared-host-deleted',
          message: `This ${kindLabel(error.kind)} is not on ${await hostName(db, host)} anymore.`,
        };
      case 'rejected':
        return { type: 'shared-host-rejected', message: error.message };
    }
  };

  const bind = (host: HostRef): SharedHostCatalog => {
    const run = async <T>(call: Promise<Result<T, CatalogGatewayError>>): Write<T> => {
      const result = await call;
      return result.success ? result : err(await describe(host, result.error));
    };
    const runVoid = async (call: Promise<Result<unknown, CatalogGatewayError>>): Write => {
      const result = await run(call);
      return result.success ? ok(undefined) : result;
    };
    return {
      host,
      createProject: (input) => run(gateway.createProject(host, input)),
      updateProject: (id, patch) => runVoid(gateway.updateProject(host, { id, patch })),
      createTask: (input) => runVoid(gateway.createTask(host, input)),
      updateTask: (id, patch) => runVoid(gateway.updateTask(host, { id, patch })),
      // A change of nothing writes nothing and answers with the record.
      readTask: (id) => run(gateway.updateTask(host, { id, patch: {} })),
      createTerminal: (input) => runVoid(gateway.createTerminal(host, input)),
      updateTerminal: (id, patch) => runVoid(gateway.updateTerminal(host, { id, patch })),
      linkConversation: (link) => runVoid(gateway.linkConversation(host, link)),
      remove: (kind, id) => runVoid(gateway.remove(host, { kind, id })),
    };
  };

  const forHost: SharedCatalogResolver['forHost'] = async (host) => {
    switch (await modeForHost(host)) {
      case 'local':
      case 'unsupported':
        return ok(null);
      case 'shared':
        return ok(bind(host));
      case 'unreachable':
        return err(await describe(host, { type: 'host-unreachable' }));
    }
  };

  return {
    forHost,
    forProject: async (projectId) => {
      const host = await projectHost(projectId);
      return host ? forHost(host) : ok(null);
    },
    modeForHost,
    modeForProject: async (projectId) => {
      const host = await projectHost(projectId);
      return host ? modeForHost(host) : 'local';
    },
  };
}

/** Runs `write` on the owning shared host, if there is one. On success the local write may follow. */
export async function writeSharedFirst(
  catalogs: Pick<SharedCatalogResolver, 'forProject'>,
  projectId: string,
  write: (catalog: SharedHostCatalog) => Write
): Write {
  const catalog = await catalogs.forProject(projectId);
  if (!catalog.success) return catalog;
  return catalog.data ? write(catalog.data) : ok(undefined);
}

async function hostName(db: Pick<AppDb, 'select'>, host: HostRef): Promise<string> {
  const connectionId = sshConnectionIdOf(host);
  if (connectionId === undefined) return 'This computer';
  const [row] = await db
    .select({ name: sshConnections.name })
    .from(sshConnections)
    .where(eq(sshConnections.id, connectionId))
    .limit(1);
  return row?.name ?? 'The host';
}

function kindLabel(kind: CatalogKind): string {
  return kind === 'conversation-link' ? 'conversation' : kind;
}

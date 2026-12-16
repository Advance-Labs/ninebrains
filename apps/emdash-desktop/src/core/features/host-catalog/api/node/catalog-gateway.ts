import type { HostRef } from '@emdash/core/primitives/host/api';
import type {
  CatalogConversationLink,
  CatalogError,
  CatalogKind,
  CatalogProject,
  CatalogTask,
  CatalogTerminal,
  CreateProjectInput,
  CreateTaskInput,
  CreateTerminalInput,
  RemoveInput,
  UpdateProjectInput,
  UpdateTaskInput,
  UpdateTerminalInput,
} from '@emdash/core/runtimes/catalog/api';
import type { Result } from '@emdash/shared';

/**
 * - `shared`: the host owns the catalog. Write there first, then the local row.
 * - `local`: this desktop owns it.
 * - `unsupported`: a connected server without the catalog, or a disconnected host that has never
 *   been sent our rows. Same behavior as `local`; the first import uploads what changed meanwhile.
 * - `unreachable`: not connected, and the host has our rows. Never treat it as `local`.
 */
export type CatalogMode = 'shared' | 'local' | 'unsupported' | 'unreachable';

export type CatalogGatewayError =
  | { type: 'host-unreachable' }
  | { type: 'already-deleted'; kind: CatalogKind; id: string }
  /** The host never had it. Unlike `rejected`, trying again cannot help. */
  | { type: 'not-found'; kind: CatalogKind; id: string }
  | { type: 'rejected'; message: string };

export type CatalogGatewayResult<T> = Promise<Result<T, CatalogGatewayError>>;

/** The desktop's way to change a shared host's catalog. Call mutations only in `shared` mode. */
export interface CatalogGateway {
  modeFor(host: HostRef): Promise<CatalogMode>;
  /** May return another id than the input's: the host keeps one project per repository. */
  createProject(host: HostRef, input: CreateProjectInput): CatalogGatewayResult<CatalogProject>;
  updateProject(host: HostRef, input: UpdateProjectInput): CatalogGatewayResult<CatalogProject>;
  createTask(host: HostRef, input: CreateTaskInput): CatalogGatewayResult<CatalogTask>;
  updateTask(host: HostRef, input: UpdateTaskInput): CatalogGatewayResult<CatalogTask>;
  createTerminal(host: HostRef, input: CreateTerminalInput): CatalogGatewayResult<CatalogTerminal>;
  updateTerminal(host: HostRef, input: UpdateTerminalInput): CatalogGatewayResult<CatalogTerminal>;
  linkConversation(
    host: HostRef,
    input: CatalogConversationLink
  ): CatalogGatewayResult<CatalogConversationLink>;
  remove(host: HostRef, input: RemoveInput): CatalogGatewayResult<void>;
}

export function toCatalogGatewayError(error: CatalogError): CatalogGatewayError {
  switch (error.type) {
    case 'deleted':
      return { type: 'already-deleted', kind: error.kind, id: error.id };
    case 'not-found':
      return { type: 'not-found', kind: error.kind, id: error.id };
    case 'conflict':
      return {
        type: 'rejected',
        message: `The host has a different ${error.field} for ${error.kind} '${error.id}'`,
      };
    case 'io':
      return { type: 'rejected', message: error.message };
  }
}

import { hostRefKey, isLocalHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import {
  applyCatalogChange,
  createCatalogProject,
  createCatalogTask,
  createCatalogTerminal,
  emptyCatalogData,
  linkCatalogConversation,
  removeFromCatalog,
  updateCatalogProject,
  updateCatalogTask,
  updateCatalogTerminal,
  type CatalogData,
  type CatalogOperationResult,
  type CatalogSnapshot,
} from '@emdash/core/runtimes/catalog/api';
import { err, ok } from '@emdash/shared';
import {
  toCatalogGatewayError,
  type CatalogGateway,
  type CatalogGatewayError,
  type CatalogGatewayResult,
  type CatalogMode,
} from './catalog-gateway';

const FAKE_HOST_ID = '00000000-0000-4000-8000-000000000000';

export type InMemoryCatalogGateway = CatalogGateway & {
  /**
   * Defaults: the local host is `local`, every other host is `shared`. For an offline host, set
   * `unreachable` if it was shared before and `unsupported` if it never was.
   */
  setMode(host: HostRef, mode: CatalogMode): void;
  /** Makes the next mutation, on any host, fail without writing. */
  failNext(error: CatalogGatewayError): void;
  snapshot(host: HostRef): CatalogSnapshot;
};

/** Test fake with the host's real catalog semantics. Not for production wiring. */
export function createInMemoryCatalogGateway(now: () => number = Date.now): InMemoryCatalogGateway {
  const modes = new Map<string, CatalogMode>();
  const hosts = new Map<string, CatalogData>();
  let nextFailure: CatalogGatewayError | null = null;

  const modeOf = (host: HostRef): CatalogMode =>
    modes.get(hostRefKey(host)) ?? (isLocalHostRef(host) ? 'local' : 'shared');
  const dataOf = (host: HostRef) => hosts.get(hostRefKey(host)) ?? emptyCatalogData(FAKE_HOST_ID);

  const run = async <T>(
    host: HostRef,
    operation: (data: CatalogData) => CatalogOperationResult<T>
  ): CatalogGatewayResult<T> => {
    const mode = modeOf(host);
    if (mode === 'unreachable') return err({ type: 'host-unreachable' });
    if (mode !== 'shared') {
      return err({ type: 'rejected', message: `Host catalog is not shared (${mode})` });
    }
    if (nextFailure) {
      const failure = nextFailure;
      nextFailure = null;
      return err(failure);
    }
    const data = dataOf(host);
    const result = operation(data);
    if (!result.success) return err(toCatalogGatewayError(result.error));
    const { value, change } = result.data;
    if (change) hosts.set(hostRefKey(host), applyCatalogChange(data, change));
    return ok(value);
  };

  return {
    setMode: (host, mode) => void modes.set(hostRefKey(host), mode),
    failNext: (error) => {
      nextFailure = error;
    },
    snapshot: (host) => dataOf(host).snapshot,
    modeFor: async (host) => modeOf(host),
    createProject: (host, input) => run(host, (data) => createCatalogProject(data, input, now())),
    updateProject: (host, input) => run(host, (data) => updateCatalogProject(data, input, now())),
    createTask: (host, input) => run(host, (data) => createCatalogTask(data, input, now())),
    updateTask: (host, input) => run(host, (data) => updateCatalogTask(data, input, now())),
    createTerminal: (host, input) => run(host, (data) => createCatalogTerminal(data, input, now())),
    updateTerminal: (host, input) => run(host, (data) => updateCatalogTerminal(data, input, now())),
    linkConversation: (host, input) => run(host, (data) => linkCatalogConversation(data, input)),
    remove: (host, input) => run(host, (data) => removeFromCatalog(data, input, now())),
  };
}

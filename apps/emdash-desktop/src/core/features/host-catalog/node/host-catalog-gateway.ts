import { isLocalHostRef, sshConnectionIdOf, type HostRef } from '@emdash/core/primitives/host/api';
import type {
  CatalogContract,
  CatalogError,
  CatalogKind,
  CatalogProject,
} from '@emdash/core/runtimes/catalog/api';
import { supportsSharedHost } from '@emdash/core/workspace-server';
import { err, ok, type Result } from '@emdash/shared';
import type { ContractClient } from '@emdash/wire/rpc';
import type { Hosts } from '@core/services/hosts/node/hosts';
import {
  toCatalogGatewayError,
  type CatalogGateway,
  type CatalogGatewayResult,
  type CatalogMode,
} from '../api/node/catalog-gateway';
import {
  CREATE_HOLD_MS,
  REMOVE_HOLD_MS,
  type Hold,
  type HoldReason,
  type LocalWrites,
} from './local-writes';

export type CatalogClient = ContractClient<CatalogContract>;

export type HostCatalogGatewayOptions = {
  hosts: Pick<Hosts, 'get'>;
  writesFor(connectionId: string): LocalWrites;
  /** Settles once this computer's own rows are on the host, or after a bounded wait. */
  waitForImport(connectionId: string): Promise<void>;
  /** Whether this computer has ever put its rows into this host's catalog. */
  hasShared(connectionId: string): boolean;
  onError?: (context: string, error: unknown) => void;
};

/** What the current connection supports; `undefined` while the host is not ready. */
export function connectedCatalogMode(
  hosts: Pick<Hosts, 'get'>,
  host: HostRef
): 'shared' | 'unsupported' | undefined {
  let minor: number | undefined;
  try {
    minor = hosts.get(host)?.runtime.agreedMinor();
  } catch {
    // The host registry is shutting down.
  }
  if (minor === undefined) return undefined;
  return supportsSharedHost(minor) ? 'shared' : 'unsupported';
}

/** Writes each change to the host that owns it, over that host's current connection. */
export function createHostCatalogGateway(options: HostCatalogGatewayOptions): CatalogGateway {
  const modeOf = (host: HostRef): CatalogMode => {
    const id = sshConnectionIdOf(host);
    if (isLocalHostRef(host) || !id) return 'local';
    // A host that never had our rows cannot have changed them, and the first import uploads
    // whatever is here by then. Only a host that has them can disagree with an offline change.
    return (
      connectedCatalogMode(options.hosts, host) ??
      (options.hasShared(id) ? 'unreachable' : 'unsupported')
    );
  };

  const run = async <T>(
    host: HostRef,
    call: (catalog: CatalogClient) => Promise<Result<T, CatalogError>>
  ): CatalogGatewayResult<T> => {
    const id = sshConnectionIdOf(host);
    const mode = modeOf(host);
    if (mode === 'unreachable') return err({ type: 'host-unreachable' });
    if (mode !== 'shared' || !id) {
      return err({ type: 'rejected', message: `Host catalog is not shared (${mode})` });
    }
    await options.waitForImport(id);
    try {
      const service = options.hosts.get(host);
      if (!service) return err({ type: 'host-unreachable' });
      const { client } = await service.runtime.client({ waitForReady: false });
      const result = await call(client.catalog);
      return result.success ? ok(result.data) : err(toCatalogGatewayError(result.error));
    } catch (error) {
      // The request may still have reached the host; the next snapshot tells.
      options.onError?.('host catalog request failed', error);
      return err({ type: 'host-unreachable' });
    }
  };

  const runHeld = async <T>(
    host: HostRef,
    [kind, id]: [CatalogKind, string],
    reason: HoldReason,
    call: (catalog: CatalogClient) => Promise<Result<T, CatalogError>>
  ): Promise<Awaited<CatalogGatewayResult<T>>> => {
    const connectionId = sshConnectionIdOf(host);
    const hold: Hold | undefined = connectionId
      ? options.writesFor(connectionId).hold(kind, id, reason)
      : undefined;
    const result = await run(host, call);
    if (result.success) hold?.expireAfter(reason === 'create' ? CREATE_HOLD_MS : REMOVE_HOLD_MS);
    else hold?.release();
    return result;
  };

  return {
    modeFor: async (host) => modeOf(host),
    async createProject(host, input) {
      const result = await runHeld<CatalogProject>(
        host,
        ['project', input.id],
        'create',
        (catalog) => catalog.createProject(input)
      );
      const id = sshConnectionIdOf(host);
      // The caller inserts the host's id, not the one it proposed.
      if (result.success && id && result.data.id !== input.id) {
        options.writesFor(id).hold('project', result.data.id, 'create').expireAfter(CREATE_HOLD_MS);
      }
      return result;
    },
    updateProject: (host, input) => run(host, (catalog) => catalog.updateProject(input)),
    createTask: (host, input) =>
      runHeld(host, ['task', input.id], 'create', (catalog) => catalog.createTask(input)),
    updateTask: (host, input) => run(host, (catalog) => catalog.updateTask(input)),
    createTerminal: (host, input) =>
      runHeld(host, ['terminal', input.id], 'create', (catalog) => catalog.createTerminal(input)),
    updateTerminal: (host, input) => run(host, (catalog) => catalog.updateTerminal(input)),
    linkConversation: (host, input) => run(host, (catalog) => catalog.linkConversation(input)),
    remove: (host, input) =>
      runHeld(host, [input.kind, input.id], 'remove', (catalog) => catalog.remove(input)),
  };
}

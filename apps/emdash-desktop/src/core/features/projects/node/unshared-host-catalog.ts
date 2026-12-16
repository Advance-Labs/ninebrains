import { isLocalHostRef } from '@emdash/core/primitives/host/api';
import { err } from '@emdash/shared';
import type { HostCatalog } from '@core/features/host-catalog/api/node/host-catalog';
import { createInMemoryCatalogGateway } from '@core/features/host-catalog/api/node/in-memory-catalog-gateway';

/** WIRING POINT: replaced by lane C's `HostCatalogService`. Every host keeps today's behaviour. */
export function createUnsharedHostCatalog(): HostCatalog {
  return {
    gateway: {
      ...createInMemoryCatalogGateway(),
      modeFor: async (host) => (isLocalHostRef(host) ? 'local' : 'unsupported'),
    },
    hideProject: async (projectId) => err({ type: 'not-remote', projectId }),
    unhideProject: async (projectId) => err({ type: 'project-not-found', projectId }),
    isHidden: () => false,
    listHiddenProjects: () => [],
    currentProjectId: (projectId) => projectId,
  };
}

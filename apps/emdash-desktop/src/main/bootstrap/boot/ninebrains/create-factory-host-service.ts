/** Desktop wiring for Machines → Devices (V-02). `FACTORY_ENABLED` only. */
import type { Scope } from '@emdash/shared/concurrency';
import { createFactoryClient } from '@core/features/machines/node/factory-identity/client';
import {
  createFactoryHostService,
  type FactoryHostService,
} from '@core/features/machines/node/factory-identity/host-service';
import {
  createFactoryIdentity,
  createPinnedPhones,
} from '@core/features/machines/node/factory-identity/identity';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { confirmPresence } from '@main/host/presence';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { log } from '@main/lib/logger';

export function createFactoryHost(deps: { db: AppDb; scope: Scope }): FactoryHostService {
  const store = new AppDbKeyValueStore<{ settings: unknown }>(deps.db, 'factory-host', log);
  const identity = createFactoryIdentity(encryptedAppSecretsStore);
  const pinnedPhones = createPinnedPhones(encryptedAppSecretsStore);
  const service = createFactoryHostService({
    settings: {
      get: () => store.get('settings'),
      set: (settings) => store.setOrThrow('settings', settings),
    },
    // The only place that makes a factory client; whatever else uses the host starts here too.
    open: (gatewayUrl) => ({
      identity,
      pinnedPhones,
      client: createFactoryClient({ gatewayUrl, identity, confirmPresence }),
    }),
    confirmPresence,
  });
  deps.scope.add(() => service.dispose());
  return service;
}

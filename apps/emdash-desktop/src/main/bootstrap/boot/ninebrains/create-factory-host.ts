/** Desktop wiring for the factory host: the one gateway client (N-04). `FACTORY_ENABLED` only. */
import type { Scope } from '@emdash/shared/concurrency';
import {
  factoryHostSettingsSchema,
  type FactoryHostSettings,
} from '@core/features/brain/api/factory-budgets';
import {
  createFactoryClient,
  type FactoryClient,
} from '@core/features/machines/node/factory-identity/client';
import { createFactoryIdentity } from '@core/features/machines/node/factory-identity/identity';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { confirmPresence } from '@main/host/presence';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { log } from '@main/lib/logger';

/** Read at start. No renderer path writes it; the Machines field (V-02) goes through main. */
export const factoryHostSettingsStore = (db: AppDb) =>
  new AppDbKeyValueStore<{ settings: FactoryHostSettings }>(db, 'factory-host', log);

export type FactoryHost = {
  /** The desktop's one factory client. Nobody makes a second. */
  client: FactoryClient;
};

/** Resolves to `undefined` without a gateway: the desktop then works alone. */
export async function createFactoryHost({
  db,
  scope,
}: {
  db: AppDb;
  scope: Scope;
}): Promise<FactoryHost | undefined> {
  const stored = factoryHostSettingsSchema.safeParse(
    await factoryHostSettingsStore(db).get('settings')
  );
  const gatewayUrl = stored.data?.gatewayUrl;
  if (!gatewayUrl) return undefined;
  const identity = createFactoryIdentity(encryptedAppSecretsStore);
  const client = createFactoryClient({ gatewayUrl, identity, confirmPresence });
  scope.add(() => client.dispose());
  return { client };
}

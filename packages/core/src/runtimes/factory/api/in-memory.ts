/** The whole factory in memory: what lanes, the PWA and tests run against. Browser-safe. */
import type { Clock } from '@emdash/shared/scheduling';
import { createInMemoryDevices, fakeVerifier } from './fakes/devices';
import { createInMemoryEscalations } from './fakes/escalations';
import {
  createFakeAuditLog,
  createFakePushSender,
  createFakeSecretStore,
  createFakeTokenMinter,
  createFakeTriageModel,
} from './fakes/ports';
import {
  createInMemoryDelivery,
  createInMemoryDrafts,
  createInMemoryFleet,
  createInMemoryHeartbeat,
  createInMemoryMonitor,
  createInMemoryProposals,
} from './fakes/services';
import { composeFactoryRuntime, type FactoryParts, type FactoryRuntime } from './runtime';
import type { HostConfig } from './services';

export const inMemoryFactoryParts: FactoryParts = {
  audit: createFakeAuditLog,
  push: createFakePushSender,
  secrets: () => createFakeSecretStore(),
  tokenMinter: () => createFakeTokenMinter(),
  triage: () => createFakeTriageModel(),
  verifier: () => fakeVerifier,
  escalations: createInMemoryEscalations,
  devices: createInMemoryDevices,
  fleet: createInMemoryFleet,
  heartbeat: createInMemoryHeartbeat,
  delivery: createInMemoryDelivery,
  monitor: createInMemoryMonitor,
  proposals: createInMemoryProposals,
  drafts: createInMemoryDrafts,
};

export function createInMemoryFactoryRuntime({
  parts,
  ...options
}: { clock?: Clock; config?: HostConfig; parts?: Partial<FactoryParts> } = {}): FactoryRuntime {
  return composeFactoryRuntime({ ...inMemoryFactoryParts, ...parts }, options);
}

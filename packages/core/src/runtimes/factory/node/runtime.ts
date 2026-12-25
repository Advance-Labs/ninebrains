/**
 * The host factory's composition root. It imports each owner's `index.ts` and does not change when
 * an owner replaces its placeholder.
 */
import type { Clock } from '@emdash/shared/scheduling';
import { composeFactoryRuntime, type FactoryRuntime } from '../api/runtime';
import type { HostConfig } from '../api/services';
import { createAudit } from './audit';
import { createVerifier } from './auth';
import { createDelivery } from './delivery';
import { createDevices } from './devices';
import { createDrafts } from './drafts';
import { createEscalations } from './escalations';
import { createFleet } from './fleet';
import { createHeartbeat } from './heartbeat';
import { createMonitor } from './monitor';
import { createProposals } from './proposals';
import { createPush } from './push';
import { createSecrets, createTokenMinter } from './secrets';
import { createTriage } from './triage';

export function createFactoryRuntime(options: {
  clock?: Clock;
  config: HostConfig;
}): FactoryRuntime {
  return composeFactoryRuntime(
    {
      audit: createAudit,
      push: createPush,
      secrets: createSecrets,
      tokenMinter: createTokenMinter,
      triage: createTriage,
      verifier: createVerifier,
      escalations: createEscalations,
      devices: createDevices,
      fleet: createFleet,
      heartbeat: createHeartbeat,
      delivery: createDelivery,
      monitor: createMonitor,
      proposals: createProposals,
      drafts: createDrafts,
    },
    options
  );
}

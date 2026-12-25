/** What the factory's budget gate waits for, built after it: intake and landing sync. */
import type { Job } from '@ninebrains/brain-core';
import type { FactoryPause } from '@core/features/brain/api/factory-budgets';
import type { IntakeService } from '@core/features/intake/node/intake-service';
import type { LandingSync } from '@core/features/landing/node/landing-sync';

export type FactoryInputs = {
  intake: Pick<IntakeService, 'isCurrent' | 'syncAfterResume'>;
  landing: Pick<LandingSync, 'baseRead'>;
};

export function createFactoryReadiness() {
  let inputs: FactoryInputs | undefined;
  return {
    bind: (next: FactoryInputs): void => void (inputs = next),
    /** Unbound, during boot, no factory job starts. */
    ready: (job: Job, pause: FactoryPause): boolean =>
      inputs !== undefined &&
      inputs.intake.isCurrent(job, pause.at) &&
      inputs.landing.baseRead(job),
    onResume: async (): Promise<void> => inputs?.intake.syncAfterResume(),
  };
}

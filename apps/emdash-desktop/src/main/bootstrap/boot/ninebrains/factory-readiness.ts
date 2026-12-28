/** What the factory's gate and Resume need, built after them: intake, landing sync and the host. */
import type { Job } from '@ninebrains/brain-core';
import type { FactoryPause } from '@core/features/brain/api/factory-budgets';
import type { HostPause } from '@core/features/intake/node/host-pause';
import type { IntakeService } from '@core/features/intake/node/intake-service';
import type { LandingSync } from '@core/features/landing/node/landing-sync';

export type FactoryInputs = {
  intake: Pick<IntakeService, 'isCurrent' | 'syncAfterResume'>;
  landing: Pick<LandingSync, 'baseRead'>;
  /** J-05: of the factory host attached now; undefined without one. */
  hostPause?(): Pick<HostPause, 'resume'> | undefined;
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
    /** Undefined without a factory host: Resume is then this desktop's alone. */
    resumeWithHost: (reason: string, resumeHere: () => Promise<void>) =>
      inputs?.hostPause?.()?.resume(reason, resumeHere),
    onResume: async (): Promise<void> => inputs?.intake.syncAfterResume(),
  };
}

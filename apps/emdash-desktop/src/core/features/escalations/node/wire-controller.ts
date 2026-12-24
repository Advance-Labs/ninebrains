import { err, ok } from '@emdash/shared';
import type { ContractImpl } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { escalationsContract } from '../api/contract';
import type { LocalSignals } from '../api/schemas';
import type { LocalSignalsService } from './local-signals-service';

/** Without a service (Mission Control off) the model stays empty. */
export function createEscalationsWireController(service: LocalSignalsService | undefined): {
  impl: ContractImpl<typeof escalationsContract>;
  dispose(): Promise<void>;
} {
  const localSignals = expose(escalationsContract.localSignals, {
    tasks: service?.tasks ?? cell<LocalSignals>({}),
  });
  return {
    impl: {
      localSignals,
      setFocusedTask: async ({ taskId }) => {
        if (!service) return err({ type: 'unavailable' as const });
        service.setFocusedTask(taskId);
        return ok<void>();
      },
    },
    dispose: () => localSignals.dispose(),
  };
}

import { err, type Result } from '@emdash/shared';
import { createController, type Controller } from '@emdash/wire/rpc';
import { factoryHostContract, type FactoryHostError } from '../../api/factory-host';
import type { FactoryHostService } from './host-service';

export type FactoryHostWireService = Pick<
  FactoryHostService,
  'overview' | 'setGateway' | 'detach' | 'pairPhone' | 'revokeDevice'
>;

/** With `FACTORY_ENABLED` off, no service is built. */
export function createFactoryHostWireController(
  service: FactoryHostWireService | undefined
): Controller {
  const answer = async <T>(
    run: (service: FactoryHostWireService) => Promise<Result<T, FactoryHostError>>
  ): Promise<Result<T, FactoryHostError>> => {
    if (!service) return err({ type: 'unavailable', message: 'The factory is off.' });
    try {
      return await run(service);
    } catch (error) {
      // The secret store or the settings row: nothing the person can repair in this panel.
      return err({
        type: 'unavailable',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };
  return createController(factoryHostContract, {
    overview: () => answer((s) => s.overview()),
    setGateway: (input) => answer((s) => s.setGateway(input)),
    detach: () => answer((s) => s.detach()),
    revokeDevice: (input) => answer((s) => s.revokeDevice(input)),
    pairPhone: {
      run: async (_input, { progress, signal }) =>
        (await service?.pairPhone(progress, signal)) ?? err({ type: 'unavailable' }),
      toError: () => ({ type: 'host_refused' }),
    },
  });
}

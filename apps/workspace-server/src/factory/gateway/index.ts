/** Owner: N-03 (the phone and desktop gateway). C0-C's placeholder listens on nothing. */
import type { FactoryRuntime } from '@emdash/core/runtimes/factory/api';
import type { FactoryConfig } from '../../config';

export async function startGateway(
  _runtime: FactoryRuntime,
  _config: FactoryConfig & { stateDir: string }
): Promise<{ dispose(): Promise<void> }> {
  return { dispose: async () => {} };
}

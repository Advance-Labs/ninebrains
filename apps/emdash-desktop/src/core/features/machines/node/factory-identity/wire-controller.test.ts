import { expect, it } from 'vitest';
import { createFactoryHostWireController } from './wire-controller';

it('answers unavailable while the factory is off, the state every build ships in', async () => {
  const controller = createFactoryHostWireController(undefined);
  const gateway = { machineId: 'm1', gatewayUrl: 'https://nb.example.ts.net' };
  const calls = { overview: {}, setGateway: gateway, detach: {}, revokeDevice: { id: 'p1' } };
  for (const [name, input] of Object.entries(calls)) {
    expect(await controller.call(name, input)).toMatchObject({
      success: false,
      error: { type: 'unavailable' },
    });
  }
});

it('reports a broken secret store instead of throwing at the panel', async () => {
  const controller = createFactoryHostWireController({
    overview: () => Promise.reject(new Error('safeStorage is not available')),
  } as never);
  expect(await controller.call('overview', {})).toMatchObject({
    error: { type: 'unavailable', message: 'safeStorage is not available' },
  });
});

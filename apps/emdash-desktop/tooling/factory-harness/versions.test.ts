/** The §5 handshake: a desktop or a phone of another major version stops, and says why. */
import { FACTORY_API_VERSION, isCompatibleApiVersion } from '@emdash/core/runtimes/factory/api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createFactoryClient,
  openNodeSocket,
} from '@core/features/machines/node/factory-identity/client';
import { hello } from '../../../mobile/src/lib/host';
import { ORIGIN, startHostWorld, type HostWorld } from './host-world';

let world: HostWorld;
beforeEach(async () => {
  world = await startHostWorld();
});
afterEach(() => world.stop());

const NEWER = `${Number(FACTORY_API_VERSION.split('.')[0]) + 1}.0`;

it('refuses a host of another major version, and connects once they match', async () => {
  expect(isCompatibleApiVersion(NEWER)).toBe(false);
  const { identity } = await world.desktop();
  const sent = vi.fn();
  const connect = (openSocket?: typeof openNodeSocket) => {
    const client = createFactoryClient({
      gatewayUrl: ORIGIN,
      identity,
      confirmPresence: async () => true,
      clock: world.clock,
      openSocket,
    });
    world.cleanups.push(() => client.dispose());
    return client;
  };
  const client = connect((url, headers) => {
    const socket = openNodeSocket(url, headers);
    const listen = socket.addEventListener.bind(socket) as (...args: unknown[]) => void;
    // The host's own challenge, with only the version changed.
    socket.addEventListener = ((type: string, listener: (event: { data?: unknown }) => void) =>
      listen(type, (event: { data?: unknown }) =>
        listener(
          typeof event.data === 'string'
            ? { data: event.data.replace(`"${FACTORY_API_VERSION}"`, `"${NEWER}"`) }
            : event
        )
      )) as typeof socket.addEventListener;
    return Object.assign(socket, { send: sent });
  });
  client.ready().catch(() => {});
  await vi.waitFor(() =>
    expect(client.problem()).toEqual({ type: 'version_mismatch', apiVersion: NEWER })
  );
  expect(sent).not.toHaveBeenCalled(); // no signed hello for a host it cannot talk to

  const upgraded = connect();
  await upgraded.ready();
  expect(upgraded.problem()).toBeNull();
});

it('stops the phone too', async () => {
  const open = async () => {
    const gateway = await world.dial();
    return { ...gateway, challenge: { ...gateway.challenge, apiVersion: NEWER } };
  };
  await expect(hello(open, { role: 'none' })).rejects.toThrow('another API version');
});

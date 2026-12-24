/** One connection to the factory: the server's challenge, then `auth.hello` first (§3.6). */
import {
  FACTORY_API_VERSION,
  factoryContract,
  type AuthHello,
  type ChallengeFrame,
} from '@emdash/core/runtimes/factory/api';
import { client, connect, type WireTransport } from '@emdash/wire/rpc';

export interface HostLink {
  transport: WireTransport;
  challenge: ChallengeFrame;
}
/** Opens a socket and resolves once the server has spoken. N-02's WebSocket transport goes here. */
export type OpenHost = () => Promise<HostLink>;

/** `refused`: the host answered and then closed, so the token or code is not accepted. */
export async function hello(openHost: OpenHost, input: AuthHello) {
  const { transport, challenge } = await openHost();
  if (challenge.apiVersion.split('.')[0] !== FACTORY_API_VERSION.split('.')[0]) {
    transport.close?.();
    throw new Error('the host speaks another API version');
  }
  const wire = client(factoryContract, connect(transport));
  const dropped = new Promise<null>((resolve) => transport.onDisconnect?.(() => resolve(null)));
  const result = await Promise.race([wire.auth.hello(input).catch(() => null), dropped]);
  if (result?.success) return { refused: false as const, wire, transport };
  transport.close?.();
  return { refused: true as const };
}

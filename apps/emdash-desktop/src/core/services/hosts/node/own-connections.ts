import type { WireTransport } from '@emdash/wire/rpc';

/** Counts the sockets this desktop holds open to one Host's workspace server. */
export class OwnConnections {
  private readonly open = new Set<symbol>();

  get count(): number {
    return this.open.size;
  }

  track(transport: WireTransport): WireTransport {
    const id = Symbol('workspace-server-connection');
    this.open.add(id);
    transport.onDisconnect(() => this.open.delete(id));
    return {
      ...transport,
      close: () => {
        this.open.delete(id);
        transport.close?.();
      },
    };
  }
}

/**
 * The server counts every open socket, ours included. Ours can change while it answers, so the
 * lower count is subtracted: warning once too often is safer than missing another computer.
 */
export function otherConnections(total: number, ownBefore: number, ownAfter: number): number {
  return Math.max(0, total - Math.min(ownBefore, ownAfter));
}

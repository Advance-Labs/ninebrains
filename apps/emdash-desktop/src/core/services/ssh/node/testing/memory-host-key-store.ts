import type { SshHostKey } from '@core/primitives/ssh/api';
import type { HostKeyAddress } from '../host-keys/host-key';
import type { HostKeyStore } from '../host-keys/host-key-store';

export class MemoryHostKeyStore implements HostKeyStore {
  readonly keys = new Map<string, SshHostKey>();

  async get(address: HostKeyAddress): Promise<SshHostKey | null> {
    return this.keys.get(id(address)) ?? null;
  }

  async remember(address: HostKeyAddress, key: SshHostKey): Promise<SshHostKey> {
    const trusted = this.keys.get(id(address)) ?? key;
    this.keys.set(id(address), trusted);
    return trusted;
  }

  async forget(address: HostKeyAddress): Promise<void> {
    this.keys.delete(id(address));
  }
}

function id({ host, port }: HostKeyAddress): string {
  return `${host}:${port}`;
}

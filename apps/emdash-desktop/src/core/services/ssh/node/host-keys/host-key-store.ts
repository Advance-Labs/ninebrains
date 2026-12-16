import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { SshHostKey } from '@core/primitives/ssh/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { kv } from '@core/services/app-db/node/schema';
import { normalizeHost, type HostKeyAddress } from './host-key';

const KEY_PREFIX = 'ssh-host-keys';

const storedSchema = z.object({
  algorithm: z.string().min(1),
  fingerprint: z.string().min(1),
  trustedAt: z.number(),
});

export interface HostKeyStore {
  get(address: HostKeyAddress): Promise<SshHostKey | null>;
  /** Records the key unless one is already trusted, and returns the trusted one. */
  remember(address: HostKeyAddress, key: SshHostKey): Promise<SshHostKey>;
  forget(address: HostKeyAddress): Promise<void>;
}

/**
 * Trusted keys by host and port, in the app's `kv` table. `AppDbKeyValueStore` is not used because
 * it turns read errors into "missing", which here would mean "trust whatever the host sends".
 */
export class AppDbHostKeyStore implements HostKeyStore {
  constructor(
    private readonly db: AppDb,
    private readonly now: () => number = Date.now
  ) {}

  async get(address: HostKeyAddress): Promise<SshHostKey | null> {
    const [row] = await this.db
      .select({ value: kv.value })
      .from(kv)
      .where(eq(kv.key, storageKey(address)))
      .limit(1);
    if (!row) return null;
    const { algorithm, fingerprint } = storedSchema.parse(JSON.parse(row.value));
    return { algorithm, fingerprint };
  }

  async remember(address: HostKeyAddress, key: SshHostKey): Promise<SshHostKey> {
    const now = this.now();
    await this.db
      .insert(kv)
      .values({
        key: storageKey(address),
        value: JSON.stringify({ ...key, trustedAt: now }),
        updatedAt: now,
      })
      .onConflictDoNothing({ target: kv.key });
    const trusted = await this.get(address);
    if (!trusted) throw new Error('The SSH host key was not saved');
    return trusted;
  }

  async forget(address: HostKeyAddress): Promise<void> {
    await this.db.delete(kv).where(eq(kv.key, storageKey(address)));
  }
}

function storageKey({ host, port }: HostKeyAddress): string {
  return `${KEY_PREFIX}:[${normalizeHost(host)}]:${port}`;
}

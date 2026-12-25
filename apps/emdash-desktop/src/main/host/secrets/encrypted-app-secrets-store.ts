import { secret, type Secret } from '@emdash/shared';
import { eq } from 'drizzle-orm';
import { safeStorage } from 'electron';
import { ISOLATED_SECRET_PREFIX } from '@core/primitives/app-identity/api/app-identity';
import type { AppDb } from '@core/services/app-db/node/db';
import { appSecrets } from '@core/services/app-db/node/schema';
import { getAppDb } from '@main/db/instance';

export class EncryptedAppSecretsStore {
  constructor(
    private readonly database?: AppDb,
    private readonly safeStorageApi = safeStorage,
    private readonly platform: NodeJS.Platform = process.platform,
    // Ninebrains: software factory H-10. Dev and profiling builds see only their own rows, even
    // when pointed at a release profile.
    private readonly keyPrefix = ''
  ) {}

  private get db(): AppDb {
    return this.database ?? getAppDb();
  }

  async getSecret(key: string): Promise<Secret<string> | null> {
    const rows = await this.db
      .select({ secret: appSecrets.secret })
      .from(appSecrets)
      .where(eq(appSecrets.key, this.keyPrefix + key))
      .limit(1);

    const encrypted = rows[0]?.secret;
    if (!encrypted) {
      return null;
    }

    this.assertSecureStorageAvailable();
    return secret(this.safeStorageApi.decryptString(Buffer.from(encrypted, 'base64')), key);
  }

  // Ninebrains: software factory K-02 matches every held secret against what it is about to push.
  async listSecretValues(): Promise<string[]> {
    const rows = await this.db
      .select({ key: appSecrets.key, secret: appSecrets.secret })
      .from(appSecrets);
    const own = rows.filter((row) => row.key.startsWith(this.keyPrefix));
    if (own.length === 0) return [];
    this.assertSecureStorageAvailable();
    return own.map((row) => this.safeStorageApi.decryptString(Buffer.from(row.secret, 'base64')));
  }

  async setSecret(key: string, value: Secret<string>): Promise<void> {
    this.assertSecureStorageAvailable();
    // Boundary disclosure: the Electron safeStorage write is a documented
    // .expose() site — plaintext leaves the Secret only to be encrypted.
    const encryptedSecret = this.safeStorageApi.encryptString(value.expose()).toString('base64');

    await this.setEncryptedSecret(key, encryptedSecret);
  }

  async setEncryptedSecret(key: string, encryptedSecret: string): Promise<void> {
    await this.db
      .insert(appSecrets)
      .values({
        key: this.keyPrefix + key,
        secret: encryptedSecret,
      })
      .onConflictDoUpdate({ target: appSecrets.key, set: { secret: encryptedSecret } })
      .execute();
  }

  async deleteSecret(key: string): Promise<void> {
    await this.db.delete(appSecrets).where(eq(appSecrets.key, this.keyPrefix + key));
  }

  private assertSecureStorageAvailable(): void {
    if (!this.safeStorageApi.isEncryptionAvailable()) {
      throw new Error('Secure secret storage is unavailable on this system.');
    }

    if (this.platform !== 'linux') {
      return;
    }

    const backend = this.safeStorageApi.getSelectedStorageBackend?.();
    if (backend === 'basic_text') {
      throw new Error(
        'Secure secret storage is unavailable: Linux safeStorage backend is basic_text.'
      );
    }
  }
}

export const encryptedAppSecretsStore = new EncryptedAppSecretsStore(
  undefined,
  undefined,
  undefined,
  ISOLATED_SECRET_PREFIX
);

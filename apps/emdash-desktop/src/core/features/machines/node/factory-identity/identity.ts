/**
 * What makes this desktop a factory client (contracts §3.4): its Ed25519 key, and the phone keys it
 * pinned. Both live only in safeStorage, through upstream's `EncryptedAppSecretsStore` (injected
 * from main: core may not import Electron), which refuses to store anything unencrypted.
 */
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { deviceSchema } from '@emdash/core/runtimes/factory/api';
import type { WebAuthnCredential } from '@emdash/core/runtimes/factory/api/webauthn';
import { secret, type Secret } from '@emdash/shared';
import { z } from 'zod';
import { registerRedactionSecret } from '@core/features/exec-runs/api/node/redact';

const DESKTOP_KEY = 'ninebrains.factory.desktop-key';
const PINNED_PHONES = 'ninebrains.factory.pinned-phones';

/** The slice of `EncryptedAppSecretsStore` this needs. */
export interface FactorySecretSink {
  getSecret(key: string): Promise<{ expose(): string } | null>;
  setSecret(key: string, value: Secret<string>): Promise<void>;
  deleteSecret(key: string): Promise<void>;
}

const keySchema = z.object({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().length(43),
  d: z.string().length(43),
});
type DesktopKey = z.infer<typeof keySchema>;

const pinnedPhoneSchema = z.object({
  deviceId: z.string(),
  label: z.string(),
  pinnedAt: z.number().int(),
  credential: deviceSchema.shape.credential.refine(
    (credential): credential is WebAuthnCredential => credential.type === 'webauthn'
  ),
});
export type PinnedPhone = z.infer<typeof pinnedPhoneSchema>;

export interface FactoryIdentity {
  /** Raw Ed25519 key, base64url. Also this desktop's device id; `authorize-desktop` takes it. */
  publicKey(): Promise<string>;
  /** Ed25519 over the UTF-8 text, base64url. */
  sign(text: string): Promise<string>;
  /** A new key, for a desktop the host revoked: a revoked key is never accepted again. */
  rotate(): Promise<string>;
}

export function createFactoryIdentity(sink: FactorySecretSink): FactoryIdentity {
  let current: Promise<DesktopKey> | undefined;

  const create = async (): Promise<DesktopKey> => {
    const key = keySchema.parse(
      generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })
    );
    registerRedactionSecret(key.d);
    await sink.setSecret(DESKTOP_KEY, secret(JSON.stringify(key), DESKTOP_KEY));
    return key;
  };
  const load = async (): Promise<DesktopKey> => {
    const stored = (await sink.getSecret(DESKTOP_KEY))?.expose();
    if (!stored) return await create();
    // An unreadable key throws: replacing it silently would lock this desktop out of its host.
    const key = keySchema.parse(JSON.parse(stored));
    registerRedactionSecret(key.d);
    return key;
  };
  /** One load at a time, so two first callers cannot make two keys. A failure may be retried. */
  const keep = (next: () => Promise<DesktopKey>) => {
    const loading = next();
    current = loading;
    loading.catch(() => {
      if (current === loading) current = undefined;
    });
    return loading;
  };
  const key = () => current ?? keep(load);

  return {
    publicKey: async () => (await key()).x,
    async sign(text) {
      const privateKey = createPrivateKey({ key: await key(), format: 'jwk' });
      return sign(null, Buffer.from(text), privateKey).toString('base64url');
    },
    rotate: async () => (await keep(create)).x,
  };
}

/** Phone keys a person confirmed at this computer. The host cannot add or change one. */
export interface PinnedPhones {
  list(): Promise<PinnedPhone[]>;
  get(deviceId: string): Promise<PinnedPhone | null>;
  pin(phone: PinnedPhone): Promise<void>;
  unpin(deviceId: string): Promise<void>;
}

export function createPinnedPhones(sink: FactorySecretSink): PinnedPhones {
  const list = async () => {
    const stored = (await sink.getSecret(PINNED_PHONES))?.expose();
    return stored ? z.array(pinnedPhoneSchema).parse(JSON.parse(stored)) : [];
  };
  let last: Promise<unknown> = Promise.resolve();
  /** Read, change, write: one at a time. */
  const change = (next: (phones: PinnedPhone[]) => PinnedPhone[]): Promise<void> => {
    const run = last.then(async () => {
      const text = JSON.stringify(next(await list()));
      await sink.setSecret(PINNED_PHONES, secret(text, PINNED_PHONES));
    });
    last = run.catch(() => {});
    return run;
  };
  const without = (deviceId: string) => (phones: PinnedPhone[]) =>
    phones.filter((phone) => phone.deviceId !== deviceId);

  return {
    list,
    get: async (deviceId) => (await list()).find((phone) => phone.deviceId === deviceId) ?? null,
    pin: (phone) => change((phones) => [...without(phone.deviceId)(phones), phone]),
    unpin: (deviceId) => change(without(deviceId)),
  };
}

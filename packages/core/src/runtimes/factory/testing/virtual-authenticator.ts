/** A software passkey for tests: real P-256 signatures, with every flag and counter settable. */
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import type { PhoneRegistration, VerdictProof } from '../api';

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const b64 = (data: Uint8Array | string) => Buffer.from(data).toString('base64url');

export interface AuthenticatorOptions {
  rpId?: string;
  origin?: string;
  signCount?: number;
  /** User verification (Face ID). */
  uv?: boolean;
  backupEligible?: boolean;
  backupState?: boolean;
  type?: string;
}

export function createVirtualAuthenticator(rpId: string, defaults: AuthenticatorOptions = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credentialId = new Uint8Array(randomBytes(16));
  const point = (value: string | undefined) => new Uint8Array(Buffer.from(value!, 'base64url'));
  const publicKeyCose = isoCBOR.encode(
    new Map<number, number | Uint8Array<ArrayBuffer>>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, point(jwk.x)],
      [-3, point(jwk.y)],
    ])
  );

  const authData = (o: AuthenticatorOptions, attested: boolean) => {
    const flags =
      0x01 |
      (o.uv === false ? 0 : 0x04) |
      (o.backupEligible ? 0x08 : 0) |
      (o.backupState ? 0x10 : 0) |
      (attested ? 0x40 : 0);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(o.signCount ?? 0);
    const key = [new Uint8Array(16), Uint8Array.of(0, 16), credentialId, publicKeyCose];
    return new Uint8Array(
      Buffer.concat([hash(o.rpId ?? rpId), Uint8Array.of(flags), count, ...(attested ? key : [])])
    );
  };
  const clientData = (type: string, challenge: Uint8Array, o: AuthenticatorOptions) =>
    JSON.stringify({
      type: o.type ?? type,
      challenge: b64(challenge),
      origin: o.origin ?? `https://${rpId}`,
      crossOrigin: false,
    });

  return {
    credentialId,
    publicKeyCose,

    /** What the phone page sends to `devices.register` after it scanned `code`. */
    register(code: string, options: AuthenticatorOptions = {}): PhoneRegistration {
      const o = { ...defaults, ...options };
      const mac = createHmac('sha256', code).update(credentialId).update(publicKeyCose);
      const object = new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData(o, true)],
      ]);
      return {
        codeHash: hash(code).toString('hex'),
        attestation: {
          attestationObject: b64(isoCBOR.encode(object as never)),
          clientDataJSON: b64(clientData('webauthn.create', hash(`nb-pair:${code}`), o)),
        },
        mac: mac.digest('base64url'),
        label: 'iPhone',
      };
    },

    sign(challenge: Uint8Array, options: AuthenticatorOptions = {}): VerdictProof {
      const o = { ...defaults, ...options };
      const authenticatorData = authData(o, false);
      const client = clientData('webauthn.get', challenge, o);
      const signed = Buffer.concat([authenticatorData, hash(client)]);
      return {
        authenticatorData: b64(authenticatorData),
        clientDataJSON: b64(client),
        signature: b64(sign('sha256', signed, privateKey)),
      };
    },
  };
}

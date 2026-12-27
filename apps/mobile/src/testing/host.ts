/** Test only: the in-memory factory behind a real handshake, and Chromium's virtual passkeys. */
import {
  acceptFactoryConnection,
  createInMemoryFactoryRuntime,
  fakeVerifier,
  fromBase64Url,
  randomToken,
  sha256,
  sha256Hex,
  toBase64Url,
  type Verifier,
} from '@emdash/core/runtimes/factory/api';
import { memoryTransportPair } from '@emdash/wire/rpc';
import { vi } from 'vitest';
import { cdp } from 'vitest/browser';
import type { AppDeps } from '../app';
import { saveDevice } from '../lib/store';
import { createRegistration } from '../pairing/pairing';

export async function addVirtualAuthenticator() {
  await cdp().send('WebAuthn.enable');
  await cdp().send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

export function host(runtime = createInMemoryFactoryRuntime()) {
  const sent: unknown[] = [];
  const drops: Array<() => void> = [];
  const openHost: AppDeps['openHost'] = () =>
    new Promise((resolve) => {
      const pair = memoryTransportPair();
      pair.right.onMessage((message) => sent.push(message));
      const stop = pair.left.onMessage((message) => {
        stop();
        resolve({ transport: pair.left, challenge: message as never });
      });
      drops.push(acceptFactoryConnection(pair.right, runtime));
    });
  return { runtime, sent, openHost, drop: () => drops.at(-1)!() };
}

/** The two integers of a DER ECDSA signature, as the 64 bytes Web Crypto takes. */
function rawSignature(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const raw = new Uint8Array(64);
  let at = 2;
  for (const end of [32, 64]) {
    const length = der[at + 1]!;
    const integer = der.slice(at + 2, at + 2 + length).slice(-32);
    raw.set(integer, end - integer.length);
    at += 2 + length;
  }
  return raw;
}

/** The real checks but for the origin, which N-04's verifier pins to `https://<RP ID>`. */
const assertionVerifier = (spki: ArrayBuffer): Verifier => ({
  ...fakeVerifier,
  async assertion(_device, proof, challenge) {
    const { subtle } = globalThis.crypto;
    const authData = fromBase64Url(proof.authenticatorData);
    const clientData = fromBase64Url(proof.clientDataJSON);
    const client = JSON.parse(new TextDecoder().decode(clientData)) as Record<string, unknown>;
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
    const key = await subtle.importKey('spki', spki, algorithm, false, ['verify']);
    const signed = new Uint8Array([...authData, ...(await sha256(clientData))]);
    return (
      client.type === 'webauthn.get' &&
      client.challenge === toBase64Url(challenge) &&
      (authData[32]! & 0x04) !== 0 &&
      (await subtle.verify(algorithm, key, rawSignature(fromBase64Url(proof.signature)), signed))
    );
  },
});

/** A phone that paired with a real (virtual) passkey, and the host that knows its key. */
export async function pairedPhone() {
  const code = randomToken();
  const create = vi.spyOn(navigator.credentials, 'create');
  const { registration, ...passkey } = await createRegistration(code, 'Phone');
  const credential = (await create.mock.results[0]!.value) as PublicKeyCredential;
  create.mockRestore();
  const spki = (credential.response as AuthenticatorAttestationResponse).getPublicKey()!;
  const runtime = createInMemoryFactoryRuntime({
    parts: { verifier: () => assertionVerifier(spki) },
  });
  runtime.devices.createPairing(await sha256Hex(code));
  const registered = await runtime.devices.register(registration);
  if (!registered.success) throw new Error(registered.error.type);
  runtime.devices.activate(registered.data.deviceId);
  await saveDevice({ ...registered.data, ...passkey, active: true });
  return { ...host(runtime), deviceId: registered.data.deviceId };
}

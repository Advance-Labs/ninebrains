/**
 * The phone's half of pairing (§3.4). The code arrives in the URL fragment, is used here as the
 * WebAuthn challenge and the MAC key, and never leaves the phone: the host gets its hash.
 */
import {
  keyFingerprint,
  sha256,
  sha256Hex,
  toBase64Url,
  type PhoneRegistration,
} from '@emdash/core/runtimes/factory/api';

/** The code in a pairing link, in its fragment, or on its own. */
export function parsePairingCode(text: string): string | null {
  return /^(?:[^#]*#)?(?:code=)?([A-Za-z0-9_-]+)$/.exec(text.trim())?.[1] ?? null;
}

/** Reads the code and clears it from the address bar and history. Call once, at startup. */
export function takePairingCode(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history: Pick<History, 'replaceState'>
): string | null {
  // Read first: `location` is live, so replaceState empties it.
  const { hash, pathname, search } = location;
  if (!hash) return null;
  history.replaceState(null, '', pathname + search);
  return parsePairingCode(hash);
}

/** Length of one CBOR item (RFC 8949); definite lengths only, which is all CTAP2 allows. */
function cborLength(data: Uint8Array, start: number): number {
  const major = data[start]! >> 5;
  const info = data[start]! & 0x1f;
  const extra = info < 24 ? 0 : 1 << (info - 24);
  let value = info < 24 ? info : 0;
  for (let i = 1; i <= extra; i++) value = value * 256 + data[start + i]!;
  let length = 1 + extra;
  if (major === 2 || major === 3) return length + value;
  if (major === 4 || major === 5) {
    const items = major === 5 ? value * 2 : value;
    for (let i = 0; i < items; i++) length += cborLength(data, start + length);
  }
  return length;
}

/** The credential id and COSE key bytes, as the host's verifier will read them. */
export function credentialFrom(authData: Uint8Array) {
  // rpIdHash(32) flags(1) signCount(4), then with the AT flag: aaguid(16) length(2) id key.
  if (!(authData[32]! & 0x40)) throw new Error('no attested credential');
  const idStart = 55;
  const keyStart = idStart + authData[53]! * 256 + authData[54]!;
  return {
    credentialId: authData.slice(idStart, keyStart),
    publicKeyCose: authData.slice(keyStart, keyStart + cborLength(authData, keyStart)),
  };
}

export async function pairingMac(
  code: string,
  credentialId: Uint8Array,
  publicKeyCose: Uint8Array
): Promise<string> {
  const { subtle } = globalThis.crypto;
  const key = await subtle.importKey(
    'raw',
    new TextEncoder().encode(code),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = new Uint8Array([...credentialId, ...publicKeyCose]);
  return toBase64Url(new Uint8Array(await subtle.sign('HMAC', key, data)));
}

/** Creates the passkey. Safari needs this to run from a tap. */
export async function createRegistration(code: string, label: string) {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: await sha256(`nb-pair:${code}`),
      rp: { name: 'Ninebrains' },
      user: {
        id: crypto.getRandomValues(new Uint8Array(16)),
        name: 'ninebrains',
        displayName: 'Ninebrains',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
    },
  })) as PublicKeyCredential;
  const response = credential.response as AuthenticatorAttestationResponse;
  const { credentialId, publicKeyCose } = credentialFrom(
    new Uint8Array(response.getAuthenticatorData())
  );
  const registration: PhoneRegistration = {
    codeHash: await sha256Hex(code),
    attestation: {
      attestationObject: toBase64Url(new Uint8Array(response.attestationObject)),
      clientDataJSON: toBase64Url(new Uint8Array(response.clientDataJSON)),
    },
    mac: await pairingMac(code, credentialId, publicKeyCose),
    label,
  };
  return {
    registration,
    fingerprint: await keyFingerprint(credentialId, publicKeyCose),
    credentialId: toBase64Url(credentialId),
  };
}

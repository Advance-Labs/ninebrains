/**
 * The one WebAuthn check, shared by the host (against the stored key) and the desktop (against the
 * key it pinned). `@simplewebauthn/server` checks the signature, RP ID hash, client data type,
 * origin, challenge, user verification and counter; it throws on the first that fails.
 *
 * Its own entry point, not part of `./index`, so the phone page does not bundle the library.
 */
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { decodeAttestationObject, parseAuthenticatorData } from '@simplewebauthn/server/helpers';
import {
  equalText,
  fromBase64Url,
  keyFingerprint,
  sha256,
  sha256Hex,
  toBase64Url,
} from './canonical';
import type { Device, PhoneRegistration } from './devices';
import {
  ESCALATION_KINDS,
  verdictChallenge,
  type Escalation,
  type VerdictProof,
} from './escalations';
import type { Verdict } from './ports';

export type WebAuthnCredential = Extract<Device['credential'], { type: 'webauthn' }>;

/** ES256 and RS256, the two the phone page asks for. */
const ALGORITHMS = [-7, -257];
/** `attestation: 'none'`; a self-attesting authenticator still answers `packed`. */
const ATTESTATION_FORMATS = ['none', 'packed'];

const originOf = (rpId: string) => `https://${rpId}`;

/** `challenge: null` accepts any: only for the host, which cannot know it. */
export async function verifyAttestation(input: {
  attestation: PhoneRegistration['attestation'];
  rpId: string;
  challenge: Uint8Array | null;
}): Promise<WebAuthnCredential | null> {
  const { attestation, rpId, challenge } = input;
  try {
    const object = decodeAttestationObject(fromBase64Url(attestation.attestationObject));
    if (!ATTESTATION_FORMATS.includes(object.get('fmt'))) return null;
    // The registration carries no separate credential id: the signed one is the only one.
    const { credentialID } = parseAuthenticatorData(object.get('authData'));
    if (!credentialID) return null;
    const id = toBase64Url(credentialID);
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: {
        id,
        rawId: id,
        type: 'public-key',
        response: attestation,
        clientExtensionResults: {},
      },
      expectedChallenge: challenge ? toBase64Url(challenge) : () => true,
      expectedOrigin: originOf(rpId),
      expectedRPID: rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
    if (!verified || !registrationInfo) return null;
    const { credential, credentialDeviceType, credentialBackedUp } = registrationInfo;
    return {
      type: 'webauthn',
      credentialId: credential.id,
      publicKeyCose: toBase64Url(credential.publicKey),
      signCount: credential.counter,
      backupEligible: credentialDeviceType === 'multiDevice',
      backupState: credentialBackedUp,
      rpId,
    };
  } catch {
    return null;
  }
}

export async function verifyAssertion(input: {
  credential: WebAuthnCredential;
  rpId: string;
  proof: VerdictProof;
  challenge: Uint8Array;
}): Promise<boolean> {
  const { credential, rpId, proof, challenge } = input;
  if (credential.rpId !== rpId) return false;
  try {
    const { verified } = await verifyAuthenticationResponse({
      response: {
        id: credential.credentialId,
        rawId: credential.credentialId,
        type: 'public-key',
        response: proof,
        clientExtensionResults: {},
      },
      expectedChallenge: toBase64Url(challenge),
      expectedOrigin: originOf(rpId),
      expectedRPID: rpId,
      credential: {
        id: credential.credentialId,
        publicKey: fromBase64Url(credential.publicKeyCose),
        counter: credential.signCount,
      },
      requireUserVerification: true,
    });
    return verified;
  } catch {
    return false;
  }
}

/** Only for a proof `verifyAssertion` accepted. */
export const proofSignCount = (proof: VerdictProof): number =>
  parseAuthenticatorData(fromBase64Url(proof.authenticatorData)).counter;

/**
 * The desktop's check of a pending registration (§3.4). The MAC and the challenge are both keyed by
 * the code, which only the desktop and the phone that scanned it hold. `null` means: pin nothing.
 */
export async function checkPhoneRegistration(input: {
  code: string;
  registration: PhoneRegistration;
  rpId: string;
}): Promise<{ credential: WebAuthnCredential; fingerprint: string } | null> {
  const { code, registration, rpId } = input;
  if (registration.codeHash !== (await sha256Hex(code))) return null;
  const challenge = await sha256(`nb-pair:${code}`);
  const { attestation } = registration;
  const credential = await verifyAttestation({ attestation, rpId, challenge });
  if (!credential) return null;
  const id = fromBase64Url(credential.credentialId);
  const key = fromBase64Url(credential.publicKeyCose);
  if (!equalText(registration.mac, await pairingMac(code, id, key))) return null;
  return { credential, fingerprint: await keyFingerprint(id, key) };
}

/** HMAC-SHA256(key = code, credentialId || publicKeyCose), base64url. */
export async function pairingMac(code: string, id: Uint8Array, key: Uint8Array): Promise<string> {
  const { subtle } = globalThis.crypto;
  const algorithm = { name: 'HMAC', hash: 'SHA-256' };
  const secret = await subtle.importKey('raw', new TextEncoder().encode(code), algorithm, false, [
    'sign',
  ]);
  const joined = new Uint8Array([...id, ...key]);
  return toBase64Url(new Uint8Array(await subtle.sign('HMAC', secret, joined)));
}

/**
 * The desktop's check of a phone's verdict before it acts on it (E-03): the binding names exactly
 * the request the desktop published, and the pinned key signed that binding.
 *
 * The caller still owns two checks: that it published `published` itself, and its own persisted
 * record of `(requestId, nonce)` it has acted on. The counter is compared with the one pinned at
 * pairing only, because verdicts for different requests may arrive out of order.
 */
export async function verifyPhoneVerdict(input: {
  verdict: Verdict;
  published: Pick<Escalation, 'id' | 'kind' | 'bindingHash' | 'revision'>;
  pinned: { deviceId: string; credential: WebAuthnCredential };
  rpId: string;
}): Promise<boolean> {
  const { verdict, published, pinned, rpId } = input;
  const { binding, proof } = verdict;
  if (!binding || !proof || verdict.expired) return false;
  const { choices } = ESCALATION_KINDS[published.kind];
  const choice = choices.find((c) => c.id === binding.choiceId);
  return (
    verdict.id === published.id &&
    binding.requestId === published.id &&
    binding.choiceId === verdict.choiceId &&
    choice?.roles.includes('phone') === true &&
    binding.bindingHash === published.bindingHash &&
    binding.revision === published.revision &&
    binding.deviceId === pinned.deviceId &&
    (await verifyAssertion({
      credential: pinned.credential,
      rpId,
      proof,
      challenge: await verdictChallenge(binding),
    }))
  );
}

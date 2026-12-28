/** One Face ID, one signature (§3.4). */
import { fromBase64Url, toBase64Url, type VerdictProof } from '@emdash/core/runtimes/factory/api';

/** Call it straight from the tap, with nothing awaited before: Safari wants the gesture. */
export async function prove(
  challenge: Uint8Array<ArrayBuffer>,
  credentialId: string
): Promise<VerdictProof> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge,
      allowCredentials: [{ type: 'public-key', id: fromBase64Url(credentialId) }],
      userVerification: 'required',
    },
  })) as PublicKeyCredential;
  const response = credential.response as AuthenticatorAssertionResponse;
  const encode = (buffer: ArrayBuffer) => toBase64Url(new Uint8Array(buffer));
  return {
    authenticatorData: encode(response.authenticatorData),
    clientDataJSON: encode(response.clientDataJSON),
    signature: encode(response.signature),
  };
}

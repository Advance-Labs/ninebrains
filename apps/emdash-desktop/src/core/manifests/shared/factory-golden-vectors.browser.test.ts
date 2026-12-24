/** Software factory: the phone's Web Crypto must agree with Node on every signed hash (R4-23). */
import {
  bindingHash,
  goldenVectors as v,
  keyFingerprint,
  toHex,
  verdictChallenge,
} from '@emdash/core/runtimes/factory/api';
import { describe, expect, it } from 'vitest';

describe('factory golden vectors in the browser', () => {
  it('match the vectors computed under Node', async () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(await bindingHash(v.bound)).toBe(v.bindingHash);
    expect(toHex(await verdictChallenge(v.binding))).toBe(v.challengeHex);
    expect(await keyFingerprint(bytes(v.credentialId), bytes(v.publicKeyCose))).toBe(v.fingerprint);
  });
});

import { describe, expect, it } from 'vitest';
import { canonicalJson, keyFingerprint, toHex } from './canonical';
import { bindingHash, verdictChallenge } from './escalations';
import { goldenVectors as v } from './golden-vectors';

const bytes = (text: string) => new TextEncoder().encode(text);
const reversed = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).reverse()) as T;

describe('golden vectors', () => {
  it('hashes are stable across key order', async () => {
    expect(await bindingHash(v.bound)).toBe(v.bindingHash);
    expect(await bindingHash(reversed(v.bound))).toBe(v.bindingHash);
    expect(toHex(await verdictChallenge(v.binding))).toBe(v.challengeHex);
    expect(toHex(await verdictChallenge(reversed(v.binding)))).toBe(v.challengeHex);
    expect(await keyFingerprint(bytes(v.credentialId), bytes(v.publicKeyCose))).toBe(v.fingerprint);
  });

  it.each(Object.keys(v.binding))('the challenge changes with %s', async (key) => {
    const field = key as keyof typeof v.binding;
    const value = v.binding[field];
    const changed = { ...v.binding, [field]: typeof value === 'number' ? value + 1 : `${value}x` };
    expect(toHex(await verdictChallenge(changed))).not.toBe(v.challengeHex);
  });

  it.each(Object.keys(v.bound))('the binding hash changes with %s', async (key) => {
    const field = key as keyof typeof v.bound;
    const changed = { ...v.bound, [field]: `${v.bound[field]}x` } as typeof v.bound;
    expect(await bindingHash(changed)).not.toBe(v.bindingHash);
  });

  it('the fingerprint changes with either input', async () => {
    expect(await keyFingerprint(bytes('other'), bytes(v.publicKeyCose))).not.toBe(v.fingerprint);
    expect(await keyFingerprint(bytes(v.credentialId), bytes('other'))).not.toBe(v.fingerprint);
  });

  it('canonical JSON refuses non-finite numbers', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson([Number.POSITIVE_INFINITY])).toThrow();
    expect(canonicalJson({ b: [1, { d: null, c: undefined }], a: 'x' })).toBe(
      '{"a":"x","b":[1,{"d":null}]}'
    );
  });
});

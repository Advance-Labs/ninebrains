import { goldenVectors, keyFingerprint, toBase64Url } from '@emdash/core/runtimes/factory/api';
import { describe, expect, it, vi } from 'vitest';
import { credentialFrom, pairingMac, parsePairingCode, takePairingCode } from './pairing';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('pairing code', () => {
  it.each(['#code=abc-_1', '#abc-_1'])('reads %s once and clears it from the URL', (hash) => {
    const replaceState = vi.fn();
    const location = { hash, pathname: '/pair', search: '' };
    expect(takePairingCode(location, { replaceState })).toBe('abc-_1');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/pair');
  });

  it('reads the code although replaceState empties the live location', () => {
    const location = { hash: '#code=abc', pathname: '/pair', search: '' };
    expect(takePairingCode(location, { replaceState: () => (location.hash = '') })).toBe('abc');
  });

  it('is null without a fragment, and for anything that is not a base64url code', () => {
    const replaceState = vi.fn();
    expect(takePairingCode({ hash: '', pathname: '/', search: '' }, { replaceState })).toBeNull();
    const bad = { hash: '#<script>', pathname: '/', search: '' };
    expect(takePairingCode(bad, { replaceState })).toBeNull();
  });
});

describe('pasted pairing code', () => {
  it.each(['abc-_1', ' abc-_1\n', 'code=abc-_1', '#abc-_1', 'https://h.test/pair#abc-_1'])(
    'reads %j',
    (text) => expect(parsePairingCode(text)).toBe('abc-_1')
  );

  it.each(['', 'https://h.test/pair', 'https://h.test/pair#', 'two words', '#<script>', '#a#b'])(
    'refuses %j',
    (text) => expect(parsePairingCode(text)).toBeNull()
  );
});

/** rpIdHash(32) flags counter(4) aaguid(16) length(2) credentialId coseKey [extensions]. */
function authData(flags: number, extensions: number[] = []) {
  const cose = [0xa2, 0x01, 0x02, 0x21, 0x43, 1, 2, 3]; // {1: 2, -2: h'010203'}
  const head = [
    ...Array.from({ length: 32 }, () => 0),
    flags,
    0,
    0,
    0,
    0,
    ...Array.from({ length: 16 }, () => 0),
  ];
  return new Uint8Array([...head, 0, 2, 7, 8, ...cose, ...extensions]);
}

describe('authenticator data', () => {
  it('yields the credential id and exactly the COSE key bytes', () => {
    const plain = credentialFrom(authData(0x45));
    expect([...plain.credentialId]).toEqual([7, 8]);
    expect([...plain.publicKeyCose]).toEqual([0xa2, 0x01, 0x02, 0x21, 0x43, 1, 2, 3]);
    const extended = credentialFrom(authData(0xc5, [0xa1, 0x61, 0x78, 0xf5]));
    expect(extended.publicKeyCose).toEqual(plain.publicKeyCose);
  });

  it('refuses data without an attested credential', () => {
    expect(() => credentialFrom(authData(0x05))).toThrow(/credential/);
  });
});

describe('hashes shared with the desktop', () => {
  it('shows the golden fingerprint', async () => {
    const shown = await keyFingerprint(
      bytes(goldenVectors.credentialId),
      bytes(goldenVectors.publicKeyCose)
    );
    expect(shown).toBe(goldenVectors.fingerprint);
  });

  it('macs credentialId || publicKeyCose under the code', async () => {
    // node:crypto createHmac('sha256', 'code').update('idkey')
    const { createHmac } = await import('node:crypto');
    const expected = toBase64Url(createHmac('sha256', 'code').update('idkey').digest());
    expect(await pairingMac('code', bytes('id'), bytes('key'))).toBe(expected);
  });
});

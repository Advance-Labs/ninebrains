import ssh2 from 'ssh2';
import { describe, expect, it } from 'vitest';
import { generateHostKey } from './ssh-test-server';

describe('generateHostKey', () => {
  // About 1 in 256 public keys starts with a zero byte, which ssh2's own generator drops.
  it('always writes an ed25519 key that ssh2 can read back', () => {
    const unreadable = Array.from({ length: 4000 }, () => generateHostKey()).filter(
      (key) => ssh2.utils.parseKey(key) instanceof Error
    );
    expect(unreadable).toEqual([]);
  });
});

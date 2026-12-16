import { homedir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expandHomePath } from './expand-home-path';

describe('expandHomePath', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, ''])('uses the OS home directory when HOME is %j', (home) => {
    vi.stubEnv('HOME', home);
    // os.homedir() itself reads HOME on POSIX, where an empty value stays empty.
    if (process.platform !== 'win32' && home === '') return;
    expect(expandHomePath('~/.ssh/id_ed25519')).toBe(`${homedir()}/.ssh/id_ed25519`);
    expect(expandHomePath('~')).toBe(homedir());
  });

  it('accepts backslashes on Windows only', () => {
    expect(expandHomePath('~\\.ssh\\id', 'C:\\Users\\me', 'win32')).toBe('C:\\Users\\me\\.ssh\\id');
    expect(expandHomePath('~\\.ssh\\id', '/home/me', 'linux')).toBe('~\\.ssh\\id');
  });

  it('leaves other paths alone', () => {
    expect(expandHomePath('/keys/id', '/home/me')).toBe('/keys/id');
    expect(expandHomePath('~other/id', '/home/me')).toBe('~other/id');
  });
});

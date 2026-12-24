import { describe, expect, it } from 'vitest';
import { hasRemoteDebuggingSwitch } from './release-guard';

const commandLine = { hasSwitch: () => false };

describe('release builds refuse remote debugging (C11)', () => {
  it.each([
    '--remote-debugging-port=0',
    '--remote-debugging-port',
    '--remote-debugging-pipe',
    '-remote-debugging-port=9222',
    '/remote-debugging-pipe',
  ])('sees %s in argv', (arg) => {
    expect(hasRemoteDebuggingSwitch(['app', arg], {}, commandLine)).toBe(true);
  });

  it('sees it in ELECTRON_EXTRA_LAUNCH_ARGS', () => {
    const env = { ELECTRON_EXTRA_LAUNCH_ARGS: '--foo --remote-debugging-port=1' };
    expect(hasRemoteDebuggingSwitch(['app'], env, commandLine)).toBe(true);
  });

  it('sees a switch Chromium parsed by another route', () => {
    const parsed = { hasSwitch: (name: string) => name === 'remote-debugging-pipe' };
    expect(hasRemoteDebuggingSwitch(['app'], {}, parsed)).toBe(true);
  });

  it('lets an ordinary launch through', () => {
    const argv = ['app', '--password-store=basic', 'remote-debugging-port'];
    expect(hasRemoteDebuggingSwitch(argv, {}, commandLine)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { loadWorkspaceServerConfig } from '../config';
import { run as doctor } from './doctor';
import { run as rollback } from './rollback';
import { parseUpgradeArgs, run as upgrade } from './upgrade';

const hash = 'a'.repeat(64);

describe('upgrade arguments', () => {
  it('reads both forms', () => {
    expect(parseUpgradeArgs(['1.2.3', '--sha256', hash, '--base-url', 'file:///srv/x/'])).toEqual({
      version: '1.2.3',
      sha256: hash,
      baseUrl: 'file:///srv/x',
    });
    expect(parseUpgradeArgs(['--tools', 'versions.lock'])).toEqual({ tools: 'versions.lock' });
  });

  it.each([
    [[], 'usage'],
    [['1.2.3'], '--sha256 is required'],
    [['1.2.3', '--sha256', 'abc'], 'invalid --sha256'],
    [['../1.2.3', '--sha256', hash], 'invalid version'],
    [['1.2.3-/../x', '--sha256', hash], 'invalid version'],
    [['1.2.3', '4.5.6', '--sha256', hash], 'usage'],
    [['1.2.3', '--tools', 'versions.lock'], 'usage'],
    [['1.2.3', '--sha256', hash, '--base-url', 'http://x'], '--base-url'],
  ])('refuses %j', (args, message) => {
    expect(() => parseUpgradeArgs(args)).toThrow(message);
  });

  it.skipIf(process.getuid?.() === 0)('needs root', async () => {
    const config = (...argv: string[]) => {
      const loaded = loadWorkspaceServerConfig(argv, {}, []);
      if (!loaded.success) throw new Error('config');
      return loaded.data;
    };
    await expect(upgrade(config('upgrade', '1.2.3', '--sha256', hash))).rejects.toThrow('sudo');
    await expect(rollback(config('rollback'))).rejects.toThrow('sudo');
    await expect(doctor(config('doctor'))).rejects.toThrow('sudo');
  });
});

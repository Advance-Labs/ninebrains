import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFactoryRuntime } from '@emdash/core/runtimes/factory/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authorizeDesktop } from './authorize-desktop';

let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'nb-authorize-'));
});
afterEach(() => rm(stateDir, { recursive: true, force: true }));

const newKey = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!;
const authorize = (args: string[], dir = stateDir) =>
  authorizeDesktop({
    command: 'authorize-desktop',
    appVersion: '0.0.0',
    serve: { kind: 'stdio' },
    factory: { factoryStateDir: dir },
    args,
  });

describe('authorize-desktop', () => {
  it('adds a desktop that a running factory sees at once, and audits it', async () => {
    const runtime = createFactoryRuntime({ config: { stateDir } });
    const key = newKey();
    expect(await authorize([key, 'MacBook'])).toMatchObject({ id: key, role: 'desktop' });
    expect(runtime.devices.get(key)).toMatchObject({ label: 'MacBook', revokedAt: null });
    const audit = await readFile(join(stateDir, 'audit', 'audit.jsonl'), 'utf8');
    expect(JSON.parse(audit)).toMatchObject({ type: 'pair', deviceId: key });

    await authorize([key]); // again changes nothing
    expect(runtime.devices.list()).toHaveLength(1);
    runtime.devices.revoke(key);
    await expect(authorize([key])).rejects.toThrow('revoked');
    await runtime.dispose();
  });

  it('refuses anything that is not one canonical Ed25519 key', async () => {
    const key = newKey();
    for (const args of [[], ['abc'], [`${key}=`], [`${key}AA`], [key, 'a\nb'], [key, 'a', 'b']]) {
      await expect(authorize(args)).rejects.toThrow();
    }
    await expect(authorize([key], join(stateDir, 'missing'))).rejects.toThrow('no factory state');
  });
});

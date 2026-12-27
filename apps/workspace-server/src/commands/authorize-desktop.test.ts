import { generateKeyPairSync } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFactoryRuntime } from '@emdash/core/runtimes/factory/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryConfig } from '../config';
import { authorizeDesktop } from './authorize-desktop';

const host = vi.hoisted(() => ({ stateDir: '', auditLogPath: '' }));
vi.mock('./factory', () => ({
  get DEFAULT_FACTORY_STATE_DIR() {
    return host.stateDir;
  },
  get DEFAULT_AUDIT_LOG_PATH() {
    return host.auditLogPath;
  },
}));

let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'nb-authorize-'));
  host.stateDir = join(stateDir, 'no-host');
  host.auditLogPath = join(stateDir, 'host-audit.log');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(stateDir, { recursive: true, force: true });
});

const newKey = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!;
const authorize = (args: string[], dir = stateDir) => authorizeWith(args, { factoryStateDir: dir });
const authorizeWith = (args: string[], factory?: FactoryConfig) =>
  authorizeDesktop({
    command: 'authorize-desktop',
    appVersion: '0.0.0',
    serve: { kind: 'stdio' },
    factory,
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

  // sudo drops EMDASH_WS_*, so nothing names the log: it must still be the host's append-only one.
  async function expectHostLog(factory?: FactoryConfig) {
    const runtime = createFactoryRuntime({ config: { stateDir } });
    await rm(join(stateDir, 'audit'), { recursive: true, force: true });
    const key = newKey();
    await expect(authorizeWith([key], factory)).rejects.toThrow(
      `cannot write the audit log ${host.auditLogPath}`
    );
    expect(runtime.devices.list().map(({ id }) => id)).not.toContain(key);

    await writeFile(host.auditLogPath, '');
    await authorizeWith([key], factory);
    const audit = await readFile(host.auditLogPath, 'utf8');
    expect(JSON.parse(audit)).toMatchObject({ type: 'pair', deviceId: key });
    await expect(access(join(stateDir, 'audit'))).rejects.toThrow('ENOENT');
    await runtime.dispose();
  }

  it("audits to the host's log, or refuses, for the host's own state dir", async () => {
    host.stateDir = stateDir;
    await expectHostLog();
    await rm(host.auditLogPath);
    await expectHostLog({ factoryStateDir: `${stateDir}/` });
  });

  it.skipIf(process.getuid?.() === 0)('does the same when root acts for the factory', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(process, 'setgroups').mockReturnValue();
    vi.spyOn(process, 'setgid').mockReturnValue();
    const setuid = vi.spyOn(process, 'setuid').mockReturnValue();
    await expectHostLog({ factoryStateDir: stateDir });
    expect(setuid).toHaveBeenCalled();
  });

  it('audits to the configured log', async () => {
    const runtime = createFactoryRuntime({ config: { stateDir } });
    const auditLogPath = join(stateDir, 'configured.log');
    await writeFile(auditLogPath, '');
    const key = newKey();
    await authorizeWith([key], { factoryStateDir: stateDir, auditLogPath });
    expect(JSON.parse(await readFile(auditLogPath, 'utf8'))).toMatchObject({
      type: 'pair',
      deviceId: key,
    });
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

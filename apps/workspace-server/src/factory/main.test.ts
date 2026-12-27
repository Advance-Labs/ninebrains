import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type * as FactoryNode from '@emdash/core/runtimes/factory/node';
import { createFactoryRuntime } from '@emdash/core/runtimes/factory/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run as runFactoryCommand } from '../commands/factory';
import { loadWorkspaceServerConfig } from '../config';
import { requestEscalationExpiry } from '../daemon/host-databases';
import { startGateway } from './gateway';
import { factoryStatusContract, FACTORY_DB_SCHEMA_VERSION, startFactory } from './main';
import { client, connect, socketTransportForPath } from './test-client';

vi.mock('./gateway', () => ({ startGateway: vi.fn(async () => ({ dispose: vi.fn() })) }));
vi.mock('@emdash/core/runtimes/factory/node', async (original) => {
  const actual = await original<typeof FactoryNode>();
  return { ...actual, createFactoryRuntime: vi.fn(actual.createFactoryRuntime) };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nbf-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const paths = () => ({ stateDir: join(dir, 'state'), socketPath: join(dir, 'run', 'status.sock') });
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

function config(env: Record<string, string>, ...args: string[]) {
  const { stateDir, socketPath } = paths();
  const loaded = loadWorkspaceServerConfig(['factory', ...args], {
    EMDASH_WS_FACTORY_STATE_DIR: stateDir,
    EMDASH_WS_FACTORY_SOCKET_PATH: socketPath,
    ...env,
  });
  if (!loaded.success) throw new Error('config');
  return loaded.data;
}

describe('factory process', () => {
  it('starts nothing while the factory is disabled', async () => {
    await expect(runFactoryCommand(config({}))).rejects.toThrow(/disabled/);
    expect(await exists(paths().stateDir)).toBe(false);
    expect(await exists(paths().socketPath)).toBe(false);
  });

  it('refuses to run as root', async () => {
    await expect(startFactory({ ...paths(), appVersion: '1', uid: 0 })).rejects.toThrow(/root/);
    expect(await exists(paths().stateDir)).toBe(false);
  });

  it('serves health and doctor on a 0600 socket in a 0700 dir', async () => {
    const factory = await startFactory({ ...paths(), appVersion: '1.2.3' });
    try {
      const { socketPath } = paths();
      expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, 'run'))).mode & 0o777).toBe(0o700);
      const transport = await socketTransportForPath(socketPath);
      const wire = client(factoryStatusContract, connect(transport));
      expect(await wire.health()).toMatchObject({ version: '1.2.3' });
      expect(await wire.doctor()).toMatchObject({
        schemaVersion: FACTORY_DB_SCHEMA_VERSION,
        heartbeat: { deadMan: 'unset' },
        monitor: { github: { enabled: false }, push: { activeSubscriptions: 0 } },
      });
      transport.close?.();
    } finally {
      await factory.dispose();
    }
    expect(await exists(paths().socketPath)).toBe(false);
  });

  it('hands the config and state dir to the gateway and disposes it', async () => {
    const env = { EMDASH_WS_FACTORY_ENABLED: 'true', EMDASH_WS_GATEWAY_HOST: 'host.test' };
    vi.mocked(startGateway).mockClear();
    const factory = await runFactoryCommand(config(env));
    if (!factory) throw new Error('no handle');
    expect(startGateway).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ gatewayHost: 'host.test', stateDir: paths().stateDir })
    );
    const gateway = await vi.mocked(startGateway).mock.results[0]!.value;
    await factory.dispose();
    expect(gateway.dispose).toHaveBeenCalledOnce();
  });

  it('starts only when the audit log named by EMDASH_WS_AUDIT_LOG_PATH exists', async () => {
    const auditLogPath = join(dir, 'audit.log');
    const env = { EMDASH_WS_FACTORY_ENABLED: 'true', EMDASH_WS_AUDIT_LOG_PATH: auditLogPath };
    await expect(runFactoryCommand(config(env))).rejects.toThrow(/ENOENT/);
    expect(await exists(auditLogPath)).toBe(false);

    await writeFile(auditLogPath, '');
    const factory = await runFactoryCommand(config(env));
    await factory?.dispose();
    expect(await exists(join(paths().stateDir, 'audit'))).toBe(false);
  });

  it('refuses a factory.db from a newer version', async () => {
    await (await startFactory({ ...paths(), appVersion: '1' })).dispose();
    const db = new DatabaseSync(join(paths().stateDir, 'factory.db'));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(
      String(FACTORY_DB_SCHEMA_VERSION + 1)
    );
    db.close();
    await expect(startFactory({ ...paths(), appVersion: '1' })).rejects.toThrow(
      'factory.db is from a newer version; upgrade or roll back the server'
    );
    await expect(runFactoryCommand(config({}, '--check'))).rejects.toThrow('newer version');
  });

  it('checks itself without starting or creating anything', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(await runFactoryCommand(config({}, '--check'))).toBeUndefined();
      expect(JSON.parse(String(write.mock.calls[0]![0]))).toEqual({ version: expect.any(String) });
    } finally {
      write.mockRestore();
    }
    expect(await exists(paths().stateDir)).toBe(false);
  });

  it('expires every open escalation once after a rollback, before it serves (F21b)', async () => {
    const expired = vi.fn(async () => exists(paths().socketPath));
    const start = async () => {
      const { createFactoryRuntime: create } = await vi.importActual<typeof FactoryNode>(
        '@emdash/core/runtimes/factory/node'
      );
      vi.mocked(createFactoryRuntime).mockImplementationOnce((options) => {
        const runtime = create(options);
        vi.spyOn(runtime.escalations, 'expireAllOpen').mockImplementation(() => void expired());
        return runtime;
      });
      await (await startFactory({ ...paths(), appVersion: '1' })).dispose();
    };
    await start();
    expect(expired).not.toHaveBeenCalled();

    await requestEscalationExpiry(paths().stateDir);
    await start();
    await start();
    expect(expired).toHaveBeenCalledOnce();
    expect(await expired.mock.results[0]!.value).toBe(false);
  });
});

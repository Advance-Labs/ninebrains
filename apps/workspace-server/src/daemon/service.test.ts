import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { managedLauncherPath } from './paths';
import {
  installService,
  isServiceManaged,
  serviceStatus,
  startService,
  stopService,
  uninstallService,
  type RunCommand,
  type ServiceOptions,
} from './service';
import { renderServiceUnit, SERVICE_UNIT_NAME, serviceUnitPath } from './systemd-unit';

const socketPath = '/tmp/nb-test/run/workspace.sock';
const health = { status: 'ok' as const, version: '1.2.3', uptimeMs: 1, protocolVersion: '9.0.0' };

/** Just enough of systemd, loginctl and the server to observe what the service commands do. */
class FakeHost {
  active = false;
  enabled = false;
  linger = false;
  lingerAllowed = true;
  unmanaged = false;
  runningVersion = '1.2.3';
  userManager = true;
  calls: string[] = [];

  run: RunCommand = async (command, args) => {
    const call = [command, ...args].join(' ').replace(` ${SERVICE_UNIT_NAME}`, '');
    this.calls.push(call);
    const reply = (exitCode: number, stdout = '', stderr = '') => ({ exitCode, stdout, stderr });
    switch (call) {
      case 'systemctl --user show --property=Version':
        return this.userManager ? reply(0) : reply(1, '', 'Failed to connect to bus');
      case 'systemctl --user is-active':
        return this.active ? reply(0, 'active\n') : reply(3, 'inactive\n');
      case 'systemctl --user is-enabled':
        return this.enabled ? reply(0, 'enabled\n') : reply(1, 'disabled\n');
      case 'systemctl --user enable':
        this.enabled = true;
        return reply(0);
      case 'systemctl --user start':
      case 'systemctl --user restart':
        if (this.unmanaged) return reply(1, '', 'socket in use');
        this.active = true;
        this.runningVersion = '1.2.3';
        return reply(0);
      case 'systemctl --user stop':
        this.active = false;
        return reply(0);
      case 'systemctl --user disable --now':
        this.active = false;
        this.enabled = false;
        return reply(0);
      case 'loginctl show-user dev --property=Linger --value':
        return reply(0, this.linger ? 'yes\n' : 'no\n');
      case 'loginctl --no-ask-password enable-linger dev':
        if (!this.lingerAllowed) return reply(1, '', 'Access denied');
        this.linger = true;
        return reply(0);
      default:
        return reply(0);
    }
  };

  probe: NonNullable<ServiceOptions['probe']> = async () =>
    this.active || this.unmanaged
      ? { success: true, data: { ...health, version: this.runningVersion } }
      : { success: false, error: { type: 'not-running', message: 'missing' } };

  stopUnmanaged = vi.fn<NonNullable<ServiceOptions['stopUnmanaged']>>(async () => {
    this.unmanaged = false;
    return {
      success: true,
      data: {
        status: 'stopped',
        paths: { socketPath, pidPath: '', lockPath: '', logPath: '' },
      },
    };
  });
}

describe('workspace-server service', () => {
  let home: string;
  let host: FakeHost;
  let options: ServiceOptions;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'nb-service-'));
    host = new FakeHost();
    options = {
      home,
      username: 'dev',
      socketPath,
      appVersion: '1.2.3',
      run: host.run,
      probe: host.probe,
      stopUnmanaged: host.stopUnmanaged,
      hasSystemd: () => true,
      timeoutMs: 2,
      retryMs: 1,
    };
    // The real launcher path is POSIX-only; the unit renderer rejects Windows paths.
    if (process.platform !== 'win32') await installLauncher();
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function installLauncher(): Promise<void> {
    const launcher = managedLauncherPath(home);
    await mkdir(dirname(launcher), { recursive: true });
    await writeFile(launcher, '#!/bin/sh\n');
    await chmod(launcher, 0o755);
  }

  async function writeInstalledUnit(socket = socketPath): Promise<void> {
    const unitPath = serviceUnitPath(home);
    await mkdir(dirname(unitPath), { recursive: true });
    await writeFile(unitPath, renderServiceUnit({ launcher: '/opt/server', socketPath: socket }));
  }

  describe.skipIf(process.platform === 'win32')('install', () => {
    it('writes, enables and starts the unit, then enables lingering', async () => {
      const result = await installService(options);

      expect(result).toMatchObject({
        success: true,
        data: { change: 'started', lingerCommand: undefined },
      });
      expect(await readFile(serviceUnitPath(home), 'utf8')).toContain(
        `ExecStart="${managedLauncherPath(home)}" serve --socket "${socketPath}"`
      );
      expect(host).toMatchObject({ active: true, enabled: true, linger: true });
    });

    it('changes nothing when run again', async () => {
      await installService(options);
      host.calls = [];

      expect(await installService(options)).toMatchObject({
        success: true,
        data: { change: 'unchanged' },
      });
      expect(host.calls.filter((call) => / (re)?start$/.test(call))).toEqual([]);
    });

    it('restarts a server of another version', async () => {
      await installService(options);
      host.runningVersion = '1.2.2';

      expect(await installService(options)).toMatchObject({
        success: true,
        data: { change: 'restarted', health: { version: '1.2.3' } },
      });
    });

    it('takes over from a server started without systemd', async () => {
      host.unmanaged = true;

      expect(await installService(options)).toMatchObject({
        success: true,
        data: { change: 'started' },
      });
      expect(host.stopUnmanaged).toHaveBeenCalledWith({ socketPath });
    });

    it('returns the exact command when lingering needs privileges', async () => {
      host.lingerAllowed = false;

      expect(await installService(options)).toMatchObject({
        success: true,
        data: { lingerCommand: 'sudo loginctl enable-linger dev' },
      });
    });
  });

  it('refuses to install without an installed server', async () => {
    await rm(managedLauncherPath(home), { force: true });

    expect(await installService(options)).toMatchObject({
      success: false,
      error: { type: 'invalid', message: expect.stringContaining('Run install.sh first') },
    });
  });

  it('refuses where systemd is absent, without running systemctl', async () => {
    for (const command of [installService, serviceStatus, startService, stopService]) {
      expect(await command({ ...options, hasSystemd: () => false })).toMatchObject({
        success: false,
        error: { type: 'unsupported', message: expect.stringContaining('systemd is not running') },
      });
    }
    expect(host.calls).toEqual([]);
  });

  it('reports an unreachable user manager instead of starting a second server', async () => {
    host.userManager = false;

    expect(await startService(options)).toMatchObject({
      success: false,
      error: { type: 'unsupported', message: expect.stringContaining('Failed to connect to bus') },
    });
  });

  it('manages only the socket named in the unit', async () => {
    expect(await isServiceManaged(options)).toBe(false);
    await writeInstalledUnit();
    expect(await isServiceManaged(options)).toBe(true);
    expect(await isServiceManaged({ ...options, socketPath: '/tmp/other.sock' })).toBe(false);
  });

  it('starts and stops through systemctl', async () => {
    await writeInstalledUnit();

    expect(await startService(options)).toMatchObject({ data: { status: 'started' } });
    expect(host.calls).toContain('systemctl --user start');
    expect(await startService(options)).toMatchObject({ data: { status: 'already-running' } });
    expect(await stopService(options)).toMatchObject({ data: { status: 'stopped' } });
    expect(host.calls).toContain('systemctl --user stop');
    expect(await stopService(options)).toMatchObject({ data: { status: 'not-running' } });
    // A pid file can outlive a reboot, so nothing is signalled unless the socket answers.
    expect(host.stopUnmanaged).not.toHaveBeenCalled();
  });

  it('reports a server that never becomes healthy', async () => {
    await writeInstalledUnit();

    expect(
      await startService({
        ...options,
        run: async (command, args) =>
          command === 'journalctl'
            ? { exitCode: 0, stdout: '{"level":"error","error":"Catalog damaged"}', stderr: '' }
            : host.run(command, args),
        probe: async () => ({ success: false, error: { type: 'not-running', message: 'nope' } }),
      })
    ).toMatchObject({
      success: false,
      error: { type: 'timeout', message: expect.stringMatching(/Catalog damaged.*journalctl/) },
    });
  });

  it('reports state from the installed unit', async () => {
    await writeInstalledUnit('/tmp/elsewhere/ws.sock');

    expect(await serviceStatus(options)).toMatchObject({
      success: true,
      data: { installed: true, active: 'inactive', socketPath: '/tmp/elsewhere/ws.sock' },
    });
  });

  it('uninstalls once and tolerates a second run', async () => {
    await writeInstalledUnit();
    host.active = true;

    expect(await uninstallService(options)).toMatchObject({ data: { status: 'removed' } });
    expect(host).toMatchObject({ active: false, enabled: false });
    await expect(readFile(serviceUnitPath(home))).rejects.toThrow();
    expect(await uninstallService(options)).toMatchObject({ data: { status: 'not-installed' } });
  });
});

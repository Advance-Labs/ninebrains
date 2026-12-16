import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { startFailureReason } from './failure-reason';
import { daemonPaths, managedLauncherPath } from './paths';
import { probeDaemon, type DaemonHealth } from './probe';
import { stopDaemon } from './stop';
import {
  renderServiceUnit,
  SERVICE_UNIT_NAME,
  serviceUnitPath,
  unitSocketPath,
} from './systemd-unit';

export type CommandResult = { exitCode: number; stdout: string; stderr: string };
export type RunCommand = (command: string, args: string[]) => Promise<CommandResult>;

export type ServiceError = {
  type: 'unsupported' | 'invalid' | 'systemd' | 'timeout' | 'stop';
  message: string;
};

export type ServiceOptions = {
  socketPath?: string;
  home?: string;
  username?: string;
  /** Version of this binary; a running server of another version is restarted by `install`. */
  appVersion?: string;
  run?: RunCommand;
  hasSystemd?: () => boolean;
  probe?: typeof probeDaemon;
  stopUnmanaged?: typeof stopDaemon;
  timeoutMs?: number;
  retryMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export type InstallServiceResult = {
  unitPath: string;
  socketPath: string;
  change: 'started' | 'restarted' | 'unchanged';
  health: DaemonHealth;
  /** Command the user must run for the service to start at boot, when we could not. */
  lingerCommand?: string;
};

export type ServiceStatus = {
  installed: boolean;
  unitPath: string;
  socketPath: string;
  enabled: string;
  active: string;
  lingering: boolean;
  health?: DaemonHealth;
};

export async function installService(
  options: ServiceOptions = {}
): Promise<Result<InstallServiceResult, ServiceError>> {
  const context = serviceContext(options);
  const supported = await requireUserSystemd(context);
  if (!supported.success) return supported;

  const launcher = managedLauncherPath(context.home);
  try {
    await access(launcher, constants.X_OK);
  } catch {
    return err({
      type: 'invalid',
      message: `No installed workspace-server at ${launcher}. Run install.sh first.`,
    });
  }

  let unit: string;
  try {
    unit = renderServiceUnit({ launcher, socketPath: context.socketPath });
  } catch (error) {
    return err({ type: 'invalid', message: errorMessage(error) });
  }

  const unitChanged = (await readUnit(context.unitPath)) !== unit;
  const wasActive = await isActive(context);
  if (unitChanged) await writeUnit(context.unitPath, unit);
  for (const args of [['daemon-reload'], ['enable', SERVICE_UNIT_NAME]]) {
    const result = await systemctl(context, args);
    if (!result.success) return result;
  }

  const before = await context.probe(context.socketPath);
  let change: InstallServiceResult['change'];
  if (!wasActive) {
    // A server started without systemd holds the socket. tmux sessions outlive it.
    const stopped = await stopUnmanagedServer(context);
    if (!stopped.success) return stopped;
    change = 'started';
  } else if (unitChanged || !before.success || before.data.version !== options.appVersion) {
    change = 'restarted';
  } else {
    change = 'unchanged';
  }

  if (change !== 'unchanged') {
    await systemctl(context, ['reset-failed', SERVICE_UNIT_NAME]);
    const result = await systemctl(context, [
      change === 'started' ? 'start' : 'restart',
      SERVICE_UNIT_NAME,
    ]);
    if (!result.success) return result;
  }
  const health = await waitForHealth(context);
  if (!health.success) return health;

  return ok({
    unitPath: context.unitPath,
    socketPath: context.socketPath,
    change,
    health: health.data,
    lingerCommand: await enableLinger(context),
  });
}

export async function uninstallService(
  options: ServiceOptions = {}
): Promise<Result<{ status: 'removed' | 'not-installed'; unitPath: string }, ServiceError>> {
  const context = serviceContext(options);
  if ((await readUnit(context.unitPath)) === undefined) {
    return ok({ status: 'not-installed' as const, unitPath: context.unitPath });
  }
  const supported = await requireUserSystemd(context);
  if (!supported.success) return supported;

  const disabled = await systemctl(context, ['disable', '--now', SERVICE_UNIT_NAME]);
  if (!disabled.success) return disabled;
  await rm(context.unitPath, { force: true });
  const reloaded = await systemctl(context, ['daemon-reload']);
  if (!reloaded.success) return reloaded;
  return ok({ status: 'removed' as const, unitPath: context.unitPath });
}

export async function serviceStatus(
  options: ServiceOptions = {}
): Promise<Result<ServiceStatus, ServiceError>> {
  const context = serviceContext(options);
  const supported = await requireUserSystemd(context);
  if (!supported.success) return supported;

  const unit = await readUnit(context.unitPath);
  const socketPath = (unit && unitSocketPath(unit)) ?? context.socketPath;
  const health = await context.probe(socketPath);
  return ok({
    installed: unit !== undefined,
    unitPath: context.unitPath,
    socketPath,
    enabled: await unitState(context, 'is-enabled'),
    active: await unitState(context, 'is-active'),
    lingering: await isLingering(context),
    ...(health.success ? { health: health.data } : {}),
  });
}

/** True when the installed unit serves this socket, so lifecycle commands must go through it. */
export async function isServiceManaged(options: ServiceOptions = {}): Promise<boolean> {
  const context = serviceContext(options);
  const unit = await readUnit(context.unitPath);
  return unit !== undefined && unitSocketPath(unit) === context.socketPath;
}

export async function startService(
  options: ServiceOptions = {}
): Promise<Result<{ status: 'started' | 'already-running'; socketPath: string }, ServiceError>> {
  const context = serviceContext(options);
  const supported = await requireUserSystemd(context);
  if (!supported.success) return supported;

  const existing = await context.probe(context.socketPath);
  if (existing.success) {
    return ok({ status: 'already-running' as const, socketPath: context.socketPath });
  }
  await systemctl(context, ['reset-failed', SERVICE_UNIT_NAME]);
  const started = await systemctl(context, ['start', SERVICE_UNIT_NAME]);
  if (!started.success) return started;
  const health = await waitForHealth(context);
  if (!health.success) return health;
  return ok({ status: 'started' as const, socketPath: context.socketPath });
}

export async function stopService(
  options: ServiceOptions = {}
): Promise<Result<{ status: 'stopped' | 'not-running'; socketPath: string }, ServiceError>> {
  const context = serviceContext(options);
  const supported = await requireUserSystemd(context);
  if (!supported.success) return supported;

  const wasActive = await isActive(context);
  const stopped = await systemctl(context, ['stop', SERVICE_UNIT_NAME]);
  if (!stopped.success) return stopped;
  const unmanaged = await stopUnmanagedServer(context);
  if (!unmanaged.success) return unmanaged;
  return ok({
    status: wasActive || unmanaged.data ? ('stopped' as const) : ('not-running' as const),
    socketPath: context.socketPath,
  });
}

/** One-line systemd state for `status` output. */
export async function describeServiceState(options: ServiceOptions = {}): Promise<string> {
  const context = serviceContext(options);
  const supported = await requireUserSystemd(context);
  if (!supported.success) return supported.error.message;
  return `${SERVICE_UNIT_NAME} is ${await unitState(context, 'is-active')}`;
}

type ServiceContext = Required<
  Pick<
    ServiceOptions,
    | 'socketPath'
    | 'home'
    | 'username'
    | 'run'
    | 'hasSystemd'
    | 'probe'
    | 'stopUnmanaged'
    | 'timeoutMs'
    | 'retryMs'
    | 'sleep'
  >
> & { unitPath: string };

function serviceContext(options: ServiceOptions): ServiceContext {
  const home = options.home ?? homedir();
  return {
    home,
    unitPath: serviceUnitPath(home),
    socketPath: daemonPaths(options.socketPath).socketPath,
    username: options.username ?? userInfo().username,
    run: options.run ?? runCommand,
    // The same check as sd_booted(3).
    hasSystemd: options.hasSystemd ?? (() => existsSync('/run/systemd/system')),
    probe: options.probe ?? probeDaemon,
    stopUnmanaged: options.stopUnmanaged ?? stopDaemon,
    timeoutMs: options.timeoutMs ?? 20_000,
    retryMs: options.retryMs ?? 100,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
}

async function requireUserSystemd(context: ServiceContext): Promise<Result<void, ServiceError>> {
  if (!context.hasSystemd()) {
    return err({
      type: 'unsupported',
      message:
        'systemd is not running, so the workspace-server service is unavailable. On WSL, set ' +
        '"[boot]\\nsystemd=true" in /etc/wsl.conf and restart the distro.',
    });
  }
  const result = await context.run('systemctl', ['--user', 'show', '--property=Version']);
  if (result.exitCode === 0) return ok();
  return err({
    type: 'unsupported',
    message:
      `Cannot reach the systemd user manager for ${context.username}: ` +
      `${result.stderr.trim() || `exit ${result.exitCode}`}. Run this from a login session of ` +
      'that user (not sudo or su).',
  });
}

/**
 * Stops a server that was started without systemd. Only when it answers on the socket: after a
 * reboot the pid file can name an unrelated process.
 */
async function stopUnmanagedServer(
  context: ServiceContext
): Promise<Result<boolean, ServiceError>> {
  if (!(await context.probe(context.socketPath)).success) return ok(false);
  const stopped = await context.stopUnmanaged({ socketPath: context.socketPath });
  if (!stopped.success) return err({ type: 'stop', message: stopped.error.message });
  return ok(stopped.data.status === 'stopped');
}

async function systemctl(
  context: ServiceContext,
  args: string[]
): Promise<Result<void, ServiceError>> {
  const result = await context.run('systemctl', ['--user', ...args]);
  if (result.exitCode === 0) return ok();
  return err({
    type: 'systemd',
    message: `systemctl --user ${args.join(' ')} failed: ${
      result.stderr.trim() || `exit ${result.exitCode}`
    }`,
  });
}

async function unitState(
  context: ServiceContext,
  query: 'is-active' | 'is-enabled'
): Promise<string> {
  // Both exit non-zero for ordinary states such as `inactive`, so read stdout instead.
  const result = await context.run('systemctl', ['--user', query, SERVICE_UNIT_NAME]);
  return result.stdout.trim() || 'unknown';
}

async function isActive(context: ServiceContext): Promise<boolean> {
  return (await unitState(context, 'is-active')) === 'active';
}

async function isLingering(context: ServiceContext): Promise<boolean> {
  const result = await context.run('loginctl', [
    'show-user',
    context.username,
    '--property=Linger',
    '--value',
  ]);
  return result.exitCode === 0 && result.stdout.trim() === 'yes';
}

async function enableLinger(context: ServiceContext): Promise<string | undefined> {
  if (await isLingering(context)) return undefined;
  await context.run('loginctl', ['--no-ask-password', 'enable-linger', context.username]);
  if (await isLingering(context)) return undefined;
  return `sudo loginctl enable-linger ${context.username}`;
}

async function waitForHealth(context: ServiceContext): Promise<Result<DaemonHealth, ServiceError>> {
  const since = Math.floor(Date.now() / 1000);
  const attempts = Math.max(1, Math.ceil(context.timeoutMs / context.retryMs));
  let message = '';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const health = await context.probe(context.socketPath);
    if (health.success) return ok(health.data);
    message = health.error.message;
    await context.sleep(context.retryMs);
  }
  return err({
    type: 'timeout',
    message:
      `The service started but did not answer health: ` +
      `${(await journalReason(context, since)) ?? message}. ` +
      `See journalctl --user -u ${SERVICE_UNIT_NAME}`,
  });
}

/** Why the service failed, if its journal since `since` (Unix seconds) says so. */
async function journalReason(context: ServiceContext, since: number): Promise<string | undefined> {
  const journal = await context.run('journalctl', [
    '--user',
    `--unit=${SERVICE_UNIT_NAME}`,
    '--output=cat',
    '--lines=200',
    `--since=@${since}`,
  ]);
  return journal.exitCode === 0 ? startFailureReason(journal.stdout) : undefined;
}

async function readUnit(unitPath: string): Promise<string | undefined> {
  try {
    return await readFile(unitPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeUnit(unitPath: string, unit: string): Promise<void> {
  await mkdir(dirname(unitPath), { recursive: true });
  const temporaryPath = `${unitPath}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, unit, { mode: 0o644 });
    await rename(temporaryPath, unitPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function runCommand(command: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { env: userManagerEnv(), encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : error.code;
        resolve({
          exitCode: typeof code === 'number' ? code : 127,
          stdout,
          stderr: stderr || (error && typeof code !== 'number' ? error.message : ''),
        });
      }
    );
  });
}

/** Non-login SSH commands can lack XDG_RUNTIME_DIR, which `systemctl --user` needs. */
function userManagerEnv(): NodeJS.ProcessEnv {
  if (process.env['XDG_RUNTIME_DIR'] || process.getuid === undefined) return process.env;
  return { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

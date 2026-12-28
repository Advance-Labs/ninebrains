/** The host image as `upgrade`, `rollback` and `doctor` see it: O-01's paths, users and units. */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { runWithTimeout, TimeoutError } from '@emdash/shared/scheduling';
import { DEFAULT_FACTORY_SOCKET_PATH, DEFAULT_FACTORY_STATE_DIR } from '../commands/factory';
import { probeFactory, type FactoryStatus } from '../factory/probe';
import { workspaceServerRuntimePaths } from '../runtime/paths';
import { defaultSocketPath } from './paths';

export const ROOT_UNITS = ['ninebrains-factory.service', 'ninebrains-triage.service'] as const;
export const DEV_UNIT = 'ninebrains-workspace-server.service';

export type HostUser = 'dev' | 'nbfactory' | 'nbtriage';

const DEV_HOME = '/home/dev';

/**
 * How long a command may take. Agents run as `dev` and can stop any process of `dev`, so its limit is
 * short; it still has to cover a copy of `dev`'s databases.
 */
const LIMITS = { command: 15 * 60_000, dev: 2 * 60_000 };

export const hostPaths = {
  versions: '/opt/ninebrains/versions',
  /** What `rollback` returns to. Root only. */
  record: '/opt/ninebrains/upgrade.json',
  /** On a tmpfs, so a power cut never leaves it behind. */
  lock: '/run/ninebrains-upgrade.lock',
  factoryEnv: '/etc/ninebrains/factory.env',
  factoryStateDir: DEFAULT_FACTORY_STATE_DIR,
  factorySocket: DEFAULT_FACTORY_SOCKET_PATH,
  auditLog: '/var/log/ninebrains-audit/audit.log',
  devSocket: defaultSocketPath(DEV_HOME),
  backups: '/mnt/nb-backups',
  meminfo: '/proc/meminfo',
  systemSlice: '/sys/fs/cgroup/system.slice',
  rebootRequired: '/run/reboot-required',
  tailscaledDefaults: '/etc/default/tailscaled',
};
export type HostPaths = typeof hostPaths;

/** `file-search.db` is left out: it is an index that rebuilds itself. */
export function devDatabases(paths: HostPaths): string[] {
  const dev = workspaceServerRuntimePaths(paths.devSocket);
  return [
    dev.catalogDatabase,
    dev.conversationsDatabase,
    dev.automationsDatabase,
    dev.workspaceRegistryDatabase,
  ];
}

export interface Host {
  paths: HostPaths;
  /** Runs as root; rejects with the command's stderr unless it exits 0. */
  run(command: string, args: string[]): Promise<string>;
  /** The same as another user, with that user's own environment. */
  as(user: HostUser, command: string, args: string[]): Promise<string>;
  /** The version this process was started from, as another user. */
  self(user: HostUser, args: string[]): Promise<string>;
  factoryStatus(): Promise<FactoryStatus>;
  log(line: string): void;
  healthTimeoutMs: number;
  /** How long the factory and triage must have run without a restart to count as healthy. */
  stableMs: number;
  pollMs: number;
}

export function systemHost(limits = LIMITS): Host {
  const paths = hostPaths;
  // The launcher goes through `current`, which moves: a rollback must not run the version it leaves.
  const script = realpathSync(process.argv[1]!);
  const run: Host['run'] = (command, args) => runCommand(command, args, limits.command);
  const as: Host['as'] = async (user, command, args) => {
    const uid = user === 'dev' ? (await run('id', ['-u', user])).trim() : undefined;
    const env = [
      'PATH=/usr/local/bin:/usr/bin:/bin',
      `HOME=${user === 'dev' ? DEV_HOME : '/tmp'}`,
      'DISABLE_AUTOUPDATER=1',
      // `systemctl --user` needs it.
      ...(uid === undefined ? [] : [`XDG_RUNTIME_DIR=/run/user/${uid}`]),
    ];
    const limit = user === 'dev' ? limits.dev : limits.command;
    const asUser = ['-u', user, '--', 'env', '-i', ...env, command, ...args];
    return runCommand('runuser', asUser, limit);
  };
  return {
    paths,
    run,
    as,
    self: (user, args) => as(user, process.execPath, [script, ...args]),
    factoryStatus: () => probeFactory(paths.factorySocket),
    log: (line) => void process.stdout.write(`${printable(line)}\n`),
    healthTimeoutMs: 90_000,
    stableMs: 10_000,
    pollMs: 1_000,
  };
}

async function runCommand(command: string, args: string[], timeoutMs: number): Promise<string> {
  const child = spawn(command, args, {
    cwd: '/', // not the caller's: the other users may not be able to read it
    // A session of its own: Ctrl-C and a hang-up reach the terminal's whole process group.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const [stdout, stderr, [code, signal]] = await runWithTimeout(
      () => Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]),
      { timeoutMs }
    );
    if (code === 0) return stdout;
    throw new Error(stderr.trim() || (signal ? `killed by ${signal}` : `exit ${code}`));
  } catch (error) {
    if (error instanceof TimeoutError) abandon(child);
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${command} failed: ${reason}`, { cause: error });
  }
}

/**
 * Ends a command without waiting for it. Its user can have stopped it, which holds back every signal
 * but SIGKILL, or can hold its output open, which holds back `close`.
 */
function abandon(child: ChildProcessByStdio<null, Readable, Readable>): void {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, 'SIGKILL'); // the whole group: `runuser` and what it runs
    } catch {
      child.kill('SIGKILL');
    }
  }
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
}

/**
 * For root's terminal. `dev` and what it runs are untrusted, and their answers are printed there: no
 * escape sequence, carriage return or invisible character may rewrite what is around them.
 */
export const printable = (text: string) => text.replace(/[^\P{C}\n]/gu, '?');

/** The same for a value inside a line, which must not start a line of its own either. */
export const oneLine = (text: string) => printable(text.replace(/\s+/g, ' ').trim());

export async function show(
  host: Host,
  unit: string,
  ...names: string[]
): Promise<Record<string, string>> {
  const text = await host.run('systemctl', ['show', `--property=${names.join(',')}`, unit]);
  return Object.fromEntries(
    text.split('\n').flatMap((line) => {
      const at = line.indexOf('=');
      return at < 0 ? [] : [[line.slice(0, at), line.slice(at + 1)]];
    })
  );
}

export function requireRoot(command: string): void {
  if (process.getuid?.() !== 0) throw new Error(`run \`${command}\` as admin, with sudo`);
}

/** A closed SSH session or Ctrl-C must not leave the host between two versions. */
export function finishOnSignals(): void {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => process.stderr.write(`${signal} ignored; finishing first\n`));
  }
  // The terminal is gone after SIGHUP; writing to it must not stop the work either.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
}

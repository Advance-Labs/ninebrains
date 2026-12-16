import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { open, stat, unlink } from 'node:fs/promises';
import { err, ok, type Result } from '@emdash/shared';
import { startFailureReason } from './failure-reason';
import { withFileLock } from './lock';
import { daemonPaths, type DaemonPaths } from './paths';
import { isProcessAlive, readPidFile, removePidFile, type ProcessSignaler } from './pid-file';
import { probeDaemon, type DaemonHealth, type DaemonProbeError } from './probe';

export type StartDaemonResult = {
  status: 'already-running' | 'started';
  paths: DaemonPaths;
  health: DaemonHealth;
  pid?: number;
};

export type StartDaemonError = {
  type: 'lock' | 'spawn' | 'timeout' | 'unhealthy';
  message: string;
};

type SpawnedDaemon = Pick<ChildProcess, 'pid' | 'unref'> & {
  once(event: 'exit', listener: () => void): unknown;
};

export type SpawnDaemon = (command: string, args: string[], options: SpawnOptions) => SpawnedDaemon;

export type StartDaemonOptions = {
  socketPath?: string;
  entrypoint?: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  retryMs?: number;
  lockTimeoutMs?: number;
  spawn?: SpawnDaemon;
  probe?: (
    socketPath: string,
    options?: { timeoutMs?: number }
  ) => Promise<Result<DaemonHealth, DaemonProbeError>>;
  signaler?: ProcessSignaler;
  sleep?: (ms: number) => Promise<void>;
};

export async function startDaemon(
  options: StartDaemonOptions = {}
): Promise<Result<StartDaemonResult, StartDaemonError>> {
  const paths = daemonPaths(options.socketPath);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryMs = options.retryMs ?? 50;

  try {
    return await withFileLock(
      paths.lockPath,
      async () => {
        const existing = await probe(paths.socketPath, options);
        if (existing.success) {
          return ok({ status: 'already-running' as const, paths, health: existing.data });
        }
        if (existing.error.type === 'unhealthy') {
          return err({
            type: 'unhealthy',
            message: existing.error.message,
          });
        }

        await cleanupDeadDaemonFiles(paths, options.signaler);
        const logStart = await fileSize(paths.logPath);
        let child: SpawnedDaemon;
        let exited = false;
        try {
          child = await spawnServeProcess(paths, options);
          child.once('exit', () => {
            exited = true;
          });
        } catch (error) {
          return err({
            type: 'spawn' as const,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        const started = await waitForHealthy(
          paths.socketPath,
          timeoutMs,
          retryMs,
          options,
          () => exited
        );
        if (!started.success) {
          // The probe only knows that nothing answers. This start's log output says why.
          const reason = startFailureReason(await readFrom(paths.logPath, logStart));
          return err({
            type: started.error.type,
            message: `${reason ?? started.error.message}. See ${paths.logPath}`,
          });
        }
        return ok({
          status: 'started' as const,
          paths,
          health: started.data,
          pid: child.pid,
        });
      },
      { timeoutMs: options.lockTimeoutMs ?? timeoutMs, retryMs }
    );
  } catch (error) {
    return err({
      type: 'lock',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function spawnServeProcess(
  paths: DaemonPaths,
  options: StartDaemonOptions
): Promise<SpawnedDaemon> {
  const entrypoint = options.entrypoint ?? process.argv[1];
  if (!entrypoint) {
    throw new Error('Cannot start workspace daemon without an entrypoint path');
  }

  const log = await open(paths.logPath, 'a');
  try {
    const child = (options.spawn ?? nodeSpawn)(
      options.execPath ?? process.execPath,
      [entrypoint, 'serve', '--socket', paths.socketPath],
      {
        detached: true,
        env: options.env ?? process.env,
        stdio: ['ignore', log.fd, log.fd],
      }
    );
    child.unref();
    return child;
  } finally {
    await log.close();
  }
}

async function waitForHealthy(
  socketPath: string,
  timeoutMs: number,
  retryMs: number,
  options: StartDaemonOptions,
  hasExited: () => boolean
): Promise<Result<DaemonHealth, StartDaemonError>> {
  const sleep = options.sleep ?? defaultSleep;
  const deadline = Date.now() + timeoutMs;
  let lastMessage = 'Workspace daemon did not become healthy';

  while (Date.now() <= deadline) {
    const result = await probe(socketPath, options);
    if (result.success) return ok(result.data);
    lastMessage = result.error.message;
    if (hasExited()) break;
    await sleep(retryMs);
  }

  return err({ type: 'timeout', message: lastMessage });
}

async function probe(socketPath: string, options: StartDaemonOptions) {
  return (options.probe ?? probeDaemon)(socketPath, { timeoutMs: options.timeoutMs ?? 1_000 });
}

async function cleanupDeadDaemonFiles(
  paths: DaemonPaths,
  signaler: ProcessSignaler = process.kill
): Promise<void> {
  const pid = await readPidFile(paths.pidPath);
  if (!pid.success || !isProcessAlive(pid.data, signaler)) {
    await removePidFile(paths.pidPath);
  }
  await unlink(paths.socketPath).catch(() => {});
}

async function fileSize(path: string): Promise<number> {
  return stat(path).then(
    (entry) => entry.size,
    () => 0
  );
}

/** Reads what was appended after `start`, at most the last 64 KiB. */
async function readFrom(path: string, start: number): Promise<string> {
  try {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      const from = Math.max(start, size - 64 * 1024);
      const buffer = Buffer.alloc(Math.max(0, size - from));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
      return buffer.toString('utf8', 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return '';
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

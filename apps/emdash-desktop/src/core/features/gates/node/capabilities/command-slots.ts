import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, totalmem, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { RunCommand } from '@emdash/gates-core';

/**
 * Ninebrains (#158): at most `slots` tests-gate commands at once on this host. Gates inside one
 * attempt already run two at a time, but separate jobs' attempts had no shared limit, so many lanes
 * verifying together each ran the project's test command side by side and swapped the machine to
 * a halt. Only shell-line commands (the tests gate) wait; the gates' own `argv` git calls are cheap
 * and pass straight through.
 *
 * The slots are the same lease files the CLI gate uses (tooling/scripts/gate-slots.mjs, which the
 * app cannot import), so `gated.mjs`, the pre-push hook and this count against one limit.
 * command-slots.test.ts runs both against one directory; change them together.
 *
 * A command whose job is aborted while it waits runs at once with the aborted signal, so the
 * runner's own abort handling answers, exactly as it would have without the limit. Waiting does
 * not count against the command's timeout, which starts when it actually runs. A command that holds
 * a slot for 90 minutes is stopped and reported as timed out.
 *
 * ponytail: polling, no queue order. The app's leases are not inherited by its commands, so a
 * `gated.mjs` inside an unsandboxed tests-gate command takes a second slot.
 */
export function limitShellCommands(
  run: RunCommand,
  slots: number,
  { dir = defaultSlotDir(), pollMs = 2_000, maxHoldMs = MAX_HOLD_MS } = {}
): RunCommand {
  // Used only when the lease directory cannot be trusted: the limit then holds inside this app.
  let local = 0;

  const tryTake = (): (() => void) | undefined => {
    if (!prepareSlotDir(dir)) {
      if (local >= slots) return undefined;
      local += 1;
      return () => void (local -= 1);
    }
    return takeSlot(dir, slots);
  };

  const acquire = async (signal: AbortSignal): Promise<(() => void) | undefined> => {
    let waiting: string | undefined;
    try {
      while (!signal.aborted) {
        const release = tryTake();
        if (release) return release;
        waiting ??= writeWaiting(dir);
        await delay(pollMs, undefined, { signal }).catch(() => {});
      }
      return undefined;
    } finally {
      if (waiting) remove(waiting);
    }
  };

  return async (command, opts) => {
    if (opts.argv) return run(command, opts);
    const release = await acquire(opts.signal);
    if (!release) return run(command, opts);
    const cap = new AbortController();
    const timer = setTimeout(() => cap.abort(), maxHoldMs);
    try {
      const signal = AbortSignal.any([opts.signal, cap.signal]);
      const result = await run(command, { ...opts, signal });
      return cap.signal.aborted ? { ...result, timedOut: true } : result;
    } finally {
      clearTimeout(timer);
      release();
    }
  };
}

const GIB = 1024 ** 3;
const MAX_HOLD_MS = 90 * 60_000;
const RECLAIM_AFTER_MS = MAX_HOLD_MS + 2 * 60_000;
const UNREADABLE_GRACE_MS = 10_000;

/**
 * The number in ~/.ninebrains/gate-slots, else one per 8 GB of RAM (2 on a 16 GB Mac), at least
 * one. NINEBRAINS_GATE_SLOTS can only lower it.
 */
export function gateCommandSlots(
  memoryBytes = totalmem(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  configFile = join(userInfo().homedir, '.ninebrains', 'gate-slots')
): number {
  const positive = (text: string | undefined) => {
    const n = Number.parseInt(text ?? '', 10);
    return n > 0 ? n : undefined;
  };
  let configured: number | undefined;
  try {
    configured = positive(readFileSync(configFile, 'utf8'));
  } catch {
    // Not configured.
  }
  const limit = configured ?? Math.max(1, Math.floor(memoryBytes / (8 * GIB)));
  return Math.min(limit, positive(env.NINEBRAINS_GATE_SLOTS) ?? limit);
}

/** Not `os.tmpdir()`: that follows TMPDIR, and each value would be its own set of slots. */
export function defaultSlotDir(): string {
  const base = process.platform === 'win32' ? tmpdir() : '/tmp';
  return join(base, `ninebrains-gate-${process.getuid?.() ?? 'user'}`);
}

/** Start time of a live process, so a reused pid is not mistaken for its owner. */
export function processStartTime(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    }
    const out = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim().split(/\s+/).join(' ');
  } catch {
    return undefined;
  }
}

interface Lease {
  pid: number;
  start?: string;
  startedAt?: number;
}

function readLease(file: string): Lease | undefined {
  try {
    const lease: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return lease && typeof lease === 'object' ? (lease as Lease) : undefined;
  } catch {
    return undefined;
  }
}

function filesIn(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Is this process holding a gate slot, or waiting for one? Read-only, for the stall watchdog: a
 * gate that is queued or running is not stalled. Only a lease file answers, never the environment.
 */
export function isHoldingLease(pid: number, startTime: string, dir = defaultSlotDir()): boolean {
  const slots = filesIn(dir).filter((file) => /[/\\]slot-\d+$/.test(file));
  return [...slots, ...filesIn(join(dir, 'waiting'))].some((file) => {
    const lease = readLease(file);
    return lease?.pid === pid && lease.start === startTime;
  });
}

/** Ours, a real directory, and writable by nobody else. Anything else could be planted. */
function prepareSlotDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory()) return false;
    if (process.getuid && st.uid !== process.getuid()) return false;
    return (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

function isStale(file: string): boolean {
  const lease = readLease(file);
  if (!lease) {
    // Someone mid-write until it is old.
    try {
      return Date.now() - statSync(file).mtimeMs > UNREADABLE_GRACE_MS;
    } catch {
      return false;
    }
  }
  if (!Number.isInteger(lease.pid) || lease.pid <= 0) return true;
  try {
    process.kill(lease.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return true;
  }
  const start = lease.start && processStartTime(lease.pid);
  if (start && start !== lease.start) return true;
  return typeof lease.startedAt === 'number' && Date.now() - lease.startedAt > RECLAIM_AFTER_MS;
}

function remove(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

let ownStart: string | undefined;
const self = () => ({ pid: process.pid, start: (ownStart ??= processStartTime(process.pid)) });

/** One pass over the slots: the release function of the slot taken, or nothing if all are held. */
function takeSlot(dir: string, slots: number): (() => void) | undefined {
  const token = randomUUID();
  const mine = { ...self(), cwd: process.cwd(), startedAt: Date.now(), token };
  // Written whole, then linked into place: an exclusive create that is never visible empty.
  const temp = join(dir, `.slot-${token}`);
  try {
    writeFileSync(temp, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
    for (let i = 0; i < slots; i += 1) {
      const file = join(dir, `slot-${i}`);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          linkSync(temp, file);
          return () => {
            // Only free the slot if it is still ours: a reclaimed slot belongs to someone else.
            if ((readLease(file) as typeof mine | undefined)?.token === token) remove(file);
          };
        } catch {
          if (!isStale(file) || !remove(file)) break;
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    remove(temp);
  }
}

/** Read by others (K-01) to leave slot waits out of a job's wall clock. */
function writeWaiting(dir: string): string | undefined {
  const file = join(dir, 'waiting', `${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(join(dir, 'waiting'), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ ...self(), since: Date.now() }), { mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

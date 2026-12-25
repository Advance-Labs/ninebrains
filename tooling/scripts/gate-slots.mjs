/**
 * Host-wide gate slots (#158): at most N heavy check runs (typecheck, tests) at once across every
 * worktree on this machine. Each `nx affected -t lint typecheck test` costs about 1 GB of swap on a
 * 16 GB Mac (tsgo alone reaches 3.5 GB), and with many agents pushing at the same time they pushed
 * swap to 14 GB and hung the app. Waiting for a slot is cheaper than all of them thrashing.
 *
 * One lease set per user for the whole host, shared by gated.mjs, the pre-push hook and the app's
 * tests gate (command-slots.ts implements the same files; command-slots.test.ts holds the two
 * together). A slot is a file, created exclusively, holding its owner's pid and process start time.
 * A slot whose owner is gone is reclaimed, so a crashed or interrupted push never wedges the others.
 * A process inside a gate reuses its slot; that is proven by process ancestry, never by an
 * environment variable an agent could set.
 *
 * A sandboxed process (a factory worker's Bash) can read the leases but not write them, on purpose:
 * a lane that could write could delete others' leases or fake its own. It asks for a slot in the
 * `-requests` directory beside them, which it may write, and the app (command-slots.ts,
 * startGateBroker) takes the slot and writes the waiting/ entry for it. With no app running it only
 * waits while every slot is held, then runs without a lease, and says so.
 *
 * ponytail: polling every 2 s, no queue order. Fairness only matters if waits get long.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GIB = 1024 ** 3;
/** An unreadable slot file is someone mid-write, not a dead owner, until it is this old. */
const UNREADABLE_GRACE_MS = 10_000;
/** A request, or the app's answer to it, this old has nobody behind it. */
const REQUEST_STALE_MS = 30_000;
/** A slot is held at most this long: the holder stops its work and releases. */
export const MAX_HOLD_MS = 90 * 60_000;
/** A lease this much older than the cap belongs to a holder that failed to let go. */
const RECLAIM_AFTER_MS = MAX_HOLD_MS + 2 * 60_000;

/** `userInfo`, not `$HOME`: every process of this user must read the same file. */
function slotConfigFile() {
  return path.join(os.userInfo().homedir, '.ninebrains', 'gate-slots');
}

const positive = (text) => {
  const n = Number.parseInt(text ?? '', 10);
  return n > 0 ? n : undefined;
};

/**
 * The number in ~/.ninebrains/gate-slots, else one slot per 8 GB of RAM (2 on a 16 GB Mac), at
 * least 1. NINEBRAINS_GATE_SLOTS can only lower it.
 */
export function slotCount(env = process.env, totalMem = os.totalmem(), configFile = slotConfigFile()) {
  let configured;
  try {
    configured = positive(readFileSync(configFile, 'utf8'));
  } catch {
    // Not configured.
  }
  const limit = configured ?? Math.max(1, Math.floor(totalMem / (8 * GIB)));
  return Math.min(limit, positive(env.NINEBRAINS_GATE_SLOTS) ?? limit);
}

/**
 * Per user, and deliberately not `os.tmpdir()`: that follows TMPDIR, which sandboxes and the tests
 * gate change, and each value would be its own set of slots.
 */
export function defaultSlotDir() {
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  return path.join(base, `ninebrains-gate-${process.getuid?.() ?? 'user'}`);
}

/**
 * Parent pid and start time of a live process, or undefined where they cannot be read (Windows, a
 * sandbox that blocks `ps`). Keep the start string identical to command-slots.ts.
 */
export function procInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { ppid: Number(fields[1]), start: fields[19] };
    }
    const out = execFileSync('/bin/ps', ['-o', 'ppid=,lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [ppid, ...start] = out.trim().split(/\s+/);
    return { ppid: Number(ppid), start: start.join(' ') };
  } catch {
    return undefined;
  }
}

/** Ours, a real directory, and writable by nobody else. Anything else could be planted. */
function slotDirIsSafe(dir) {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (process.getuid && st.uid !== process.getuid()) return false;
    return (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readOwner(file) {
  try {
    const owner = JSON.parse(readFileSync(file, 'utf8'));
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

function fileAgeMs(file, now) {
  try {
    return now - statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Dead owner, a reused pid, or a lease held well past the cap. */
function leaseIsStale(held, { isAlive, info, now }) {
  if (!isAlive(held.pid)) return true;
  const start = held.start && info(held.pid)?.start;
  if (start && start !== held.start) return true;
  return typeof held.startedAt === 'number' && now - held.startedAt > RECLAIM_AFTER_MS;
}

/** Is `pid` running inside a gate process that already holds a slot? */
function insideHeldGate(dir, pid, info) {
  const gates = new Map();
  for (const name of readdirSync(dir).filter((f) => f.startsWith('slot-'))) {
    const held = readOwner(path.join(dir, name));
    // `nest` marks a gate process. The app holds leases too, but not all its children are inside one.
    if (held?.nest === true && held.start) gates.set(held.pid, held.start);
  }
  if (gates.size === 0) return false;
  for (let parent = info(pid)?.ppid; parent > 1; ) {
    const next = info(parent);
    if (gates.has(parent) && next?.start === gates.get(parent)) return true;
    parent = next?.ppid;
  }
  return false;
}

/** For the wait message only: digits for the pid, a plain basename for the worktree. */
const showPid = (pid) => String(pid).replace(/[^\d]/g, '') || '?';
const showDir = (cwd) => path.basename(String(cwd ?? '?')).replace(/[^\w.-]/g, '?').slice(0, 60) || '?';

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Ask the app to take a slot for this process. Returns the release function, or nothing when no app
 * answers. The request file's age is the only sign of life: a sandbox may hide pids.
 */
function requestSlot({ dir, owner, sleep, log, pollMs, maxWaitMs, now }) {
  const requests = `${dir}-requests`;
  const appAlive = () => fileAgeMs(path.join(requests, '.broker'), now()) < REQUEST_STALE_MS;
  if (!slotDirIsSafe(requests) || !existsSync(path.join(requests, '.broker')) || !appAlive()) return;
  const id = randomUUID();
  const file = path.join(requests, id);
  const beat = () => {
    try {
      writeFileSync(file, JSON.stringify({ pid: owner.pid, cwd: owner.cwd }), { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  };
  const drop = () => {
    try {
      unlinkSync(file);
    } catch {
      // Already gone.
    }
  };
  const started = now();
  let announced = false;
  while (beat() && appAlive()) {
    if (leaseForRequest(dir, id)) {
      const timer = setInterval(beat, pollMs);
      timer.unref();
      // For a gate nested in this one: it must not wait for a second slot.
      process.env.NINEBRAINS_GATE_REQUEST = id;
      return () => {
        clearInterval(timer);
        delete process.env.NINEBRAINS_GATE_REQUEST;
        drop();
      };
    }
    if (now() - started >= maxWaitMs) {
      log(`pre-push: waited ${Math.round(maxWaitMs / 60_000)} min for a gate slot; running anyway.`);
      drop();
      return () => {};
    }
    if (!announced) log('pre-push: waiting for the app to give this sandbox a gate slot.');
    announced = true;
    sleep(pollMs);
  }
  drop();
}

function leaseForRequest(dir, id) {
  try {
    return readdirSync(dir).some(
      (name) => name.startsWith('slot-') && readOwner(path.join(dir, name))?.request === id
    );
  } catch {
    return false;
  }
}

export function acquireGateSlot({
  slots = slotCount(),
  dir = defaultSlotDir(),
  owner = { pid: process.pid, cwd: process.cwd() },
  isAlive = pidAlive,
  sleep = sleepSync,
  log = console.error,
  pollMs = 2_000,
  maxWaitMs = 30 * 60_000,
  now = Date.now,
  info = procInfo,
  // Tests only: behave as a process whose sandbox forbids writing `dir`.
  readOnly = false,
} = {}) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    log(`pre-push: cannot create ${dir} (${error.code}); running WITHOUT a gate slot.`);
    return () => {};
  }
  if (!slotDirIsSafe(dir)) {
    log(`pre-push: ${dir} is not a private directory; running WITHOUT a gate slot.`);
    return () => {};
  }
  if (insideHeldGate(dir, owner.pid, info)) return () => {};
  const started = now();
  const mine = { ...owner, start: info(owner.pid)?.start, startedAt: started, nest: true };
  // Read by others (K-01) to leave slot waits out of a job's wall clock.
  const waiting = path.join(dir, 'waiting', `${owner.pid}-${started}`);
  try {
    if (readOnly) throw Object.assign(new Error('read-only'), { code: 'EPERM' });
    const probe = path.join(dir, `.probe-${process.pid}-${started}`);
    writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
    unlinkSync(probe);
  } catch (error) {
    readOnly = true;
    log(`pre-push: cannot write ${dir} (${error.code}, a sandbox?).`);
    // Proven by a lease the app wrote, never by the variable alone.
    const outer = process.env.NINEBRAINS_GATE_REQUEST;
    if (outer && leaseForRequest(dir, outer)) return () => {};
    const brokered = requestSlot({ dir, owner, sleep, log, pollMs, maxWaitMs, now });
    if (brokered) return brokered;
    log('pre-push: no app to take a slot for this process; can only wait for a free one.');
  }
  let announced = false;
  const stopWaiting = () => {
    try {
      if (announced) unlinkSync(waiting);
    } catch {
      // Never written, or already gone.
    }
  };
  for (;;) {
    // First, every pass: whatever happens below, no push waits longer than this.
    if (now() - started >= maxWaitMs) {
      log(`pre-push: waited ${Math.round(maxWaitMs / 60_000)} min for a gate slot; running anyway.`);
      stopWaiting();
      return () => {};
    }
    const holders = [];
    let reclaimed = false;
    for (let i = 0; i < slots; i += 1) {
      const file = path.join(dir, `slot-${i}`);
      if (readOnly) {
        const held = readOwner(file);
        const free = held
          ? leaseIsStale(held, { isAlive, info, now: now() })
          : !existsSync(file) || fileAgeMs(file, now()) > UNREADABLE_GRACE_MS;
        if (free) {
          stopWaiting();
          log('pre-push: a gate slot is free; running WITHOUT a lease of our own.');
          return () => {};
        }
        holders.push(held ?? { pid: '?', cwd: '?' });
        continue;
      }
      // Written whole to a private temp name, then linked into place: the slot file is never
      // visible empty, so no waiter can mistake a slot being taken for a dead owner's.
      const temp = path.join(dir, `.slot-${i}-${process.pid}-${started}`);
      try {
        const fd = openSync(temp, 'wx', 0o600);
        writeSync(fd, JSON.stringify(mine));
        closeSync(fd);
      } catch (error) {
        log(`pre-push: cannot write a lease (${error.code}); running WITHOUT a gate slot.`);
        return () => {};
      }
      try {
        linkSync(temp, file);
        unlinkSync(temp);
        stopWaiting();
        if (announced) log(`pre-push: got a gate slot after ${Math.round((now() - started) / 1000)}s.`);
        return () => {
          // Only free the slot if it is still ours: a reclaimed slot belongs to someone else.
          const held = readOwner(file);
          if (held?.pid === mine.pid && held?.startedAt === mine.startedAt) {
            try {
              unlinkSync(file);
            } catch {
              // Already gone.
            }
          }
        };
      } catch (error) {
        try {
          unlinkSync(temp);
        } catch {
          // Nothing to clean.
        }
        if (error.code !== 'EEXIST') {
          log(`pre-push: cannot take a lease (${error.code}); running WITHOUT a gate slot.`);
          return () => {};
        }
      }
      const held = readOwner(file);
      const stale = held
        ? leaseIsStale(held, { isAlive, info, now: now() })
        : fileAgeMs(file, now()) > UNREADABLE_GRACE_MS;
      if (stale) {
        try {
          unlinkSync(file);
          reclaimed = true;
          continue;
        } catch (error) {
          // Gone already counts as reclaimed; anything else (not ours to delete) counts as held,
          // so this pass still sleeps and the maximum wait still applies.
          if (error.code === 'ENOENT') {
            reclaimed = true;
            continue;
          }
        }
      }
      holders.push(held ?? { pid: '?', cwd: '?' });
    }
    if (reclaimed) continue; // try the freed slot straight away
    if (!announced) {
      announced = true;
      try {
        mkdirSync(path.dirname(waiting), { recursive: true, mode: 0o700 });
        const entry = { pid: mine.pid, start: mine.start, since: started };
        writeFileSync(waiting, JSON.stringify(entry), { mode: 0o600 });
      } catch {
        // Only the accounting suffers.
      }
      const who = holders.map((h) => `pid ${showPid(h.pid)} in ${showDir(h.cwd)}`).join(', ');
      log(
        `pre-push: all ${slots} gate slot(s) busy (${who}); waiting so checks don't run side by side. ` +
          `NINEBRAINS_GATE_SLOTS=<n> changes the limit.`
      );
    }
    sleep(pollMs);
  }
}

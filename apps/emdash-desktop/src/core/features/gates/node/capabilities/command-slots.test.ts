import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { CommandResult, RunCommand } from '@emdash/gates-core';
import { afterEach, describe, expect, it } from 'vitest';
import { gateRequestDir } from '@core/features/exec-runs/api/node/sandbox-settings';
import {
  defaultSlotDir,
  gateCommandSlots,
  isHoldingLease,
  limitShellCommands,
  longHeldLeases,
  processStartTime,
  startGateBroker,
} from './command-slots';

const dirs: string[] = [];
/** Never the real host lease directory. */
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'command-slots-'));
  dirs.push(dir, `${dir}-requests`);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const limit = (run: RunCommand, slots: number, extra: { maxHoldMs?: number } = {}) =>
  limitShellCommands(run, slots, { dir: freshDir(), pollMs: 1, ...extra });

const result = { exitCode: 0 } as unknown as CommandResult;

/** A fake runner whose commands finish only when the test says so. */
function controlledRunner() {
  const started: string[] = [];
  const finishers = new Map<string, () => void>();
  const failers = new Map<string, (error: Error) => void>();
  const run: RunCommand = (command) =>
    new Promise<CommandResult>((resolve, reject) => {
      started.push(command);
      finishers.set(command, () => resolve(result));
      failers.set(command, reject);
    });
  return {
    run,
    started,
    finish: (command: string) => finishers.get(command)!(),
    fail: (command: string) => failers.get(command)!(new Error('boom')),
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 100));
const opts = (signal = new AbortController().signal) => ({ cwd: '/wt', signal });

describe('limitShellCommands', () => {
  it('runs at most `slots` test commands at once and starts the next when one ends', async () => {
    const runner = controlledRunner();
    const limited = limit(runner.run, 2);
    const a = limited('pnpm test # a', opts());
    const b = limited('pnpm test # b', opts());
    const c = limited('pnpm test # c', opts());
    await tick();
    expect(runner.started).toEqual(['pnpm test # a', 'pnpm test # b']);

    runner.finish('pnpm test # a');
    await a;
    await tick();
    expect(runner.started).toEqual(['pnpm test # a', 'pnpm test # b', 'pnpm test # c']);
    runner.finish('pnpm test # b');
    runner.finish('pnpm test # c');
    await Promise.all([b, c]);
  });

  it("lets the gates' own argv git calls through without waiting", async () => {
    const runner = controlledRunner();
    const limited = limit(runner.run, 1);
    void limited('pnpm test', opts());
    void limited('pnpm test # waits', opts());
    void limited('git', { ...opts(), argv: ['status'] });
    await tick();
    // The slot is full, yet the git call ran; only the second test command waits.
    expect([...runner.started].sort()).toEqual(['git', 'pnpm test']);
  });

  it('runs an aborted waiter at once, so the runner reports the abort, and keeps the count right', async () => {
    const runner = controlledRunner();
    const limited = limit(runner.run, 1);
    const first = limited('pnpm test # first', opts());
    const controller = new AbortController();
    void limited('pnpm test # aborted', opts(controller.signal));
    await tick();
    expect(runner.started).toEqual(['pnpm test # first']);

    controller.abort();
    await tick();
    expect(runner.started).toEqual(['pnpm test # first', 'pnpm test # aborted']);

    // The aborted run never held the slot, so finishing it frees nothing extra.
    runner.finish('pnpm test # aborted');
    runner.finish('pnpm test # first');
    await first;
    void limited('pnpm test # next', opts());
    void limited('pnpm test # after', opts());
    await tick();
    expect(runner.started.slice(2)).toEqual(['pnpm test # next']);
  });

  it('frees the slot when a command fails', async () => {
    const runner = controlledRunner();
    const limited = limit(runner.run, 1);
    const failing = limited('pnpm test # fails', opts());
    void limited('pnpm test # next', opts());
    await tick();
    runner.fail('pnpm test # fails');
    await expect(failing).rejects.toThrow('boom');
    await tick();
    expect(runner.started).toEqual(['pnpm test # fails', 'pnpm test # next']);
  });
});

describe('gateCommandSlots', () => {
  const GIB = 1024 ** 3;
  const count = (gb: number, env = {}, configFile = '/nonexistent/gate-slots') =>
    gateCommandSlots(gb * GIB, env, configFile);

  it('is one per 8 GB of RAM, at least one', () => {
    expect([4, 16, 64].map((gb) => count(gb))).toEqual([1, 2, 8]);
  });

  it('reads the config file, and the environment can only lower it', () => {
    const config = join(freshDir(), 'gate-slots');
    writeFileSync(config, '1\n');
    expect(count(64, { NINEBRAINS_GATE_SLOTS: '99' }, config)).toBe(1);
    expect(count(64, { NINEBRAINS_GATE_SLOTS: '3' })).toBe(3);
  });
});

/** The mjs lease code (gated.mjs, pre-push) in another process, against the same directory. */
const SLOTS_MJS = new URL(
  '../../../../../../../../tooling/scripts/gate-slots.mjs',
  import.meta.url
);
const importSlots = `import * as gate from ${JSON.stringify(SLOTS_MJS.href)};`;

/** Takes `count` slots and holds them until its stdin closes. */
async function cliGate(dir: string, count: number) {
  const script = `${importSlots}
    const releases = [];
    for (let i = 0; i < ${count}; i += 1) {
      releases.push(gate.acquireGateSlot({ dir: ${JSON.stringify(dir)}, slots: ${count}, log() {} }));
    }
    process.stdout.write('held');
    process.stdin.on('end', () => releases.forEach((release) => release())).resume();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
  await new Promise((resolve) => child.stdout.once('data', resolve));
  return {
    pid: child.pid!,
    stop: () =>
      new Promise((resolve) => {
        child.once('close', resolve);
        child.stdin.end();
      }),
  };
}

/** Whether a CLI gate in a child of this process had to wait for the only slot. */
function cliGateWaits(dir: string): boolean {
  const script = `${importSlots}
    let naps = 0;
    gate.acquireGateSlot({ dir: ${JSON.stringify(dir)}, slots: 1, log() {}, maxWaitMs: 100, pollMs: 10,
      sleep: (ms) => { naps += 1; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } });
    process.stdout.write(String(naps > 0));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  return out === 'true';
}

describe('one host-wide lease set', () => {
  const waitingEntries = (dir: string) => {
    try {
      return readdirSync(join(dir, 'waiting')).map(
        (name) => JSON.parse(readFileSync(join(dir, 'waiting', name), 'utf8')) as unknown
      );
    } catch {
      return [];
    }
  };

  it('a worker command waits while CLI gates hold both slots, with a waiting entry meanwhile', async () => {
    const dir = freshDir();
    const cli = await cliGate(dir, 2);
    const runner = controlledRunner();
    const limited = limitShellCommands(runner.run, 2, { dir, pollMs: 5 });
    const start = processStartTime(process.pid)!;

    const job = limited('pnpm test', opts());
    await tick();
    expect(runner.started).toEqual([]);
    expect(waitingEntries(dir)).toEqual([{ pid: process.pid, start, since: expect.any(Number) }]);
    expect(isHoldingLease(process.pid, start, dir)).toBe(true);
    // Both implementations read the same start time for the same process.
    expect(isHoldingLease(cli.pid, processStartTime(cli.pid)!, dir)).toBe(true);
    expect(isHoldingLease(cli.pid, 'another process', dir)).toBe(false);

    await cli.stop();
    await tick();
    expect(runner.started).toEqual(['pnpm test']);
    expect(waitingEntries(dir)).toEqual([]);
    runner.finish('pnpm test');
    await job;
    expect(isHoldingLease(process.pid, start, dir)).toBe(false);
  });

  it('lists the slots held for more than 30 minutes, by whom, until they are stale', () => {
    const dir = freshDir();
    // Another live process, standing in for a `gated.mjs`.
    const pid = process.ppid;
    const start = processStartTime(pid);
    const lease = (slot: number, minutes: number, over: object = {}) => {
      const startedAt = Date.now() - minutes * 60_000;
      const held = { pid, start, cwd: '/w/fix\n<b>', startedAt, ...over };
      writeFileSync(join(dir, `slot-${slot}`), JSON.stringify(held));
      return `${slot}:${startedAt}`;
    };
    lease(0, 29);
    const long = lease(1, 31);
    const forWorker = lease(2, 89, { cwd: '/', worker: { pid: 42, start: 'x' } });
    lease(3, 40, { start: 'another process' });
    lease(4, 40, { startedAt: undefined });
    lease(5, 93);
    writeFileSync(join(dir, 'slot-6'), 'not json');
    expect(longHeldLeases(dir)).toEqual([
      { id: long, pid, folder: 'fix??b?' },
      { id: forWorker, pid: 42, folder: null },
    ]);
    expect(longHeldLeases(join(dir, 'missing'))).toEqual([]);
  });

  it("names the worktree of the app's own command, and never the app's pid", async () => {
    const dir = freshDir();
    const runner = controlledRunner();
    const job = limitShellCommands(runner.run, 1, { dir })('pnpm test', {
      ...opts(),
      cwd: '/lanes/fix-login',
    });
    await tick();
    const file = join(dir, 'slot-0');
    const age = (over: object = {}) => {
      const lease = JSON.parse(readFileSync(file, 'utf8')) as object;
      const old = { ...lease, startedAt: Date.now() - 31 * 60_000, ...over };
      writeFileSync(file, JSON.stringify(old));
    };
    age();
    expect(longHeldLeases(dir)).toMatchObject([{ pid: null, folder: 'fix-login' }]);
    // A second Ninebrains on this Mac (dev next to release) shares the lease directory.
    age({ pid: process.ppid, start: processStartTime(process.ppid) });
    expect(longHeldLeases(dir)).toMatchObject([{ pid: null, folder: 'fix-login' }]);
    // The worker's pid is worker-written, so it can claim to be the app's.
    age({ worker: { pid: process.pid, start: 'x' } });
    expect(longHeldLeases(dir)).toMatchObject([{ pid: null, folder: 'fix-login' }]);
    runner.finish('pnpm test');
    await job;
    expect(longHeldLeases(dir)).toEqual([]);
  });

  it('a CLI gate waits for the app, even one the app started', async () => {
    const dir = freshDir();
    const runner = controlledRunner();
    const limited = limitShellCommands(runner.run, 1, { dir, pollMs: 5 });
    const job = limited('pnpm test', opts());
    await tick();
    expect(cliGateWaits(dir)).toBe(true);
    runner.finish('pnpm test');
    await job;
    expect(cliGateWaits(dir)).toBe(false);
  });

  it('reclaims a lease whose pid now belongs to another process', async () => {
    const dir = freshDir();
    const stale = { pid: process.pid, start: 'long ago', startedAt: Date.now() };
    writeFileSync(join(dir, 'slot-0'), JSON.stringify(stale));
    const runner = controlledRunner();
    void limitShellCommands(runner.run, 1, { dir, pollMs: 5 })('pnpm test', opts());
    await tick();
    expect(runner.started).toEqual(['pnpm test']);
    runner.finish('pnpm test');
  });

  it('stops a command at the maximum hold and releases its slot', async () => {
    const dir = freshDir();
    const run: RunCommand = (_command, { signal }) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve(result)));
    const limited = limitShellCommands(run, 1, { dir, maxHoldMs: 20 });
    await expect(limited('sleep 99999', opts())).resolves.toMatchObject({ timedOut: true });
    expect(readdirSync(dir).filter((name) => name.startsWith('slot-'))).toEqual([]);
  });
});

/**
 * A factory worker's `gated.mjs`: it may not write the lease directory (`readOnly` stands in for
 * the sandbox), so the app takes the slot for it.
 */
function sandboxedGate(dir: string, command: string) {
  const script = `${importSlots}
    import { runGated } from ${JSON.stringify(new URL('./gated.mjs', SLOTS_MJS).href)};
    process.exit(await runGated(['sh', '-c', ${JSON.stringify(command)}], { acquire: () =>
      gate.acquireGateSlot({ dir: ${JSON.stringify(dir)}, readOnly: true, pollMs: 10, log() {} }) }));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
  return { pid: child.pid!, code: new Promise((resolve) => child.once('close', resolve)) };
}

describe('sandboxed workers, through the app', () => {
  const slotFiles = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('slot-'));

  it('run one at a time on one slot, with a waiting entry and a lease the app holds', async () => {
    const dir = freshDir();
    const stop = startGateBroker(1, { dir, pollMs: 10 });
    try {
      const lock = join(dir, '..', `${basename(dir)}-lock`);
      dirs.push(lock);
      // mkdir fails if another worker's command is running at the same time.
      const command = `mkdir '${lock}' || exit 1; sleep 0.4; rmdir '${lock}'`;
      const workers = [1, 2, 3].map(() => sandboxedGate(dir, command));
      const seen = { waiting: false, holding: false };
      const probe = setInterval(() => {
        for (const worker of workers) {
          const start = processStartTime(worker.pid);
          if (!start || !isHoldingLease(worker.pid, start, dir)) continue;
          if (readdirSync(dir).includes('waiting') && readdirSync(join(dir, 'waiting')).length) {
            seen.waiting = true;
          }
          seen.holding = true;
        }
      }, 20);
      expect(await Promise.all(workers.map((worker) => worker.code))).toEqual([0, 0, 0]);
      clearInterval(probe);
      expect(seen).toEqual({ waiting: true, holding: true });
      await expect.poll(() => slotFiles(dir)).toEqual([]);
      expect(readdirSync(join(dir, 'waiting'))).toEqual([]);
    } finally {
      stop();
    }
  }, 20_000);

  it('a nested gate reuses the slot the app holds for the outer one', async () => {
    const dir = freshDir();
    const stop = startGateBroker(1, { dir, pollMs: 10 });
    try {
      const inner = `import { acquireGateSlot } from '${SLOTS_MJS.href}';
        acquireGateSlot({ dir: '${dir}', readOnly: true, pollMs: 10, log() {} })();`;
      const command = `'${process.execPath}' --input-type=module -e "${inner}"`;
      expect(await sandboxedGate(dir, command).code).toBe(0);
    } finally {
      stop();
    }
  }, 10_000);

  it('never writes or reads through a link a worker planted', async () => {
    const dir = freshDir();
    const target = join(dir, 'precious');
    writeFileSync(target, 'keep');
    mkdirSync(`${dir}-requests`, { mode: 0o700 });
    symlinkSync(target, join(`${dir}-requests`, '.broker'));
    symlinkSync(target, join(`${dir}-requests`, '00000000-0000-0000-0000-000000000000'));
    const stop = startGateBroker(1, { dir, pollMs: 5 });
    await tick();
    expect(readFileSync(target, 'utf8')).toBe('keep');
    expect(slotFiles(dir)).toEqual([]);
    stop();
  });

  it('uses the one request directory a worker sandbox may write', () => {
    expect(gateRequestDir()).toBe(`${defaultSlotDir()}-requests`);
  });
});

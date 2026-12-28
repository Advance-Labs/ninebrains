// Run: node --test tooling/scripts/gated.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acquireGateSlot, defaultSlotDir, procInfo, slotCount } from './gate-slots.mjs';
import { runGated } from './gated.mjs';

const GATED = fileURLToPath(new URL('./gated.mjs', import.meta.url));
const SLOTS = new URL('./gate-slots.mjs', import.meta.url).href;
const dirs = [];
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'gated-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const slotFiles = (dir) => readdirSync(dir).filter((f) => f.startsWith('slot-'));
const quiet = (dir, extra = {}) => ({ dir, slots: 1, log: () => {}, ...extra });
const gate = (dir, extra = {}) => () => acquireGateSlot(quiet(dir, extra));
/** A second process taking a slot in `dir`; prints what it did. */
const otherProcess = (dir) =>
  `import { acquireGateSlot } from ${JSON.stringify(SLOTS)};
   let naps = 0;
   acquireGateSlot({ dir: ${JSON.stringify(dir)}, slots: 1, log: () => {}, pollMs: 20, maxWaitMs: 200,
     sleep: (ms) => { naps += 1; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } });
   process.stdout.write(String(naps > 0));`;

describe('gated.mjs', () => {
  it('runs argv[0] with its args inside a slot, and frees it with the exit code', async () => {
    const dir = freshDir();
    const out = join(dir, 'seen');
    const code = await runGated(
      ['sh', '-c', `ls "${dir}" > "${out}"; exit 3`],
      { acquire: gate(dir) }
    );
    assert.equal(code, 3);
    assert.match(readFileSync(out, 'utf8'), /slot-0/);
    assert.equal(slotFiles(dir).length, 0);
  });

  it('runs when started through a symlink (how ~/.claude points at it)', () => {
    const dir = freshDir();
    symlinkSync(GATED, join(dir, 'gated.mjs'));
    const result = spawnSync(process.execPath, [join(dir, 'gated.mjs')], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage/);
  });

  it('stops its child and frees the slot after the maximum hold', async () => {
    const dir = freshDir();
    const code = await runGated(['sh', '-c', "trap '' TERM; sleep 30"], {
      acquire: gate(dir),
      maxHoldMs: 200,
      killGraceMs: 100,
    });
    assert.equal(code, 124);
    assert.equal(slotFiles(dir).length, 0);
  });

  it('forwards a signal to the child and releases only after it exits', async () => {
    const dir = freshDir();
    const script = `import { runGated } from ${JSON.stringify(new URL('./gated.mjs', import.meta.url).href)};
      import { acquireGateSlot } from ${JSON.stringify(SLOTS)};
      process.exit(await runGated(['sleep', '30'], { acquire: () => acquireGateSlot({ dir: ${JSON.stringify(dir)}, slots: 1 }) }));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
    while (!existsSync(join(dir, 'slot-0'))) await delay(20);
    await delay(100);
    child.kill('SIGTERM');
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 143);
    assert.equal(slotFiles(dir).length, 0);
  });
});

describe('host-wide leases', () => {
  it('records the owner pid and its start time', () => {
    const dir = freshDir();
    const release = acquireGateSlot(quiet(dir));
    const lease = JSON.parse(readFileSync(join(dir, 'slot-0'), 'utf8'));
    assert.equal(lease.pid, process.pid);
    assert.equal(lease.start, procInfo(process.pid).start);
    release();
  });

  it('reclaims a live pid whose start time differs (the pid was reused)', () => {
    const dir = freshDir();
    writeFileSync(join(dir, 'slot-0'), JSON.stringify({ pid: process.pid, start: 'long ago', startedAt: Date.now() }));
    let slept = false;
    acquireGateSlot(quiet(dir, { sleep: () => (slept = true), maxWaitMs: 50 }))();
    assert.equal(slept, false);
  });

  it('lets a gate nested inside a gate process reuse its slot, proven by ancestry', () => {
    const dir = freshDir();
    const release = acquireGateSlot(quiet(dir));
    const run = () =>
      spawnSync(process.execPath, ['--input-type=module', '-e', otherProcess(dir)], { encoding: 'utf8' }).stdout;
    assert.equal(run(), 'false');
    release();
  });

  it('ignores an environment flag claiming the gate is held', () => {
    const dir = freshDir();
    // A real, live, unrelated process holds the only slot.
    writeFileSync(join(dir, 'slot-0'), JSON.stringify({ pid: 1, startedAt: Date.now(), nest: true }));
    process.env.NINEBRAINS_GATE_HELD = '1';
    let slept = 0;
    let clock = Date.now();
    try {
      acquireGateSlot(quiet(dir, { now: () => clock, sleep: () => (slept += 1, (clock += 60_000)), maxWaitMs: 60_000 }));
    } finally {
      delete process.env.NINEBRAINS_GATE_HELD;
    }
    // pid 1 is every process's ancestor, and is still not a gate we sit inside.
    assert.equal(slept, 1);
  });

  it('keeps a waiting entry (pid, start time, since) for exactly as long as it waits', () => {
    const dir = freshDir();
    const holder = acquireGateSlot(quiet(dir, { owner: { pid: 999_999, cwd: '/w' }, isAlive: () => true }));
    let seen;
    const release = acquireGateSlot(
      quiet(dir, {
        isAlive: () => true,
        sleep: () => {
          const [name] = readdirSync(join(dir, 'waiting'));
          seen = JSON.parse(readFileSync(join(dir, 'waiting', name), 'utf8'));
          holder();
        },
      })
    );
    assert.equal(seen.pid, process.pid);
    assert.equal(seen.start, procInfo(process.pid).start);
    assert.equal(typeof seen.since, 'number');
    assert.equal(readdirSync(join(dir, 'waiting')).length, 0);
    release();
  });

  it('uses one directory per user whatever TMPDIR says', () => {
    const before = process.env.TMPDIR;
    process.env.TMPDIR = '/somewhere/else';
    try {
      assert.equal(defaultSlotDir(), `/tmp/ninebrains-gate-${process.getuid()}`);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  });

  it('takes the slot count from the config file; the environment can only lower it', () => {
    const config = join(freshDir(), 'gate-slots');
    writeFileSync(config, '1\n');
    const GIB = 1024 ** 3;
    assert.equal(slotCount({}, 64 * GIB, config), 1);
    assert.equal(slotCount({ NINEBRAINS_GATE_SLOTS: '99' }, 64 * GIB, config), 1);
    assert.equal(slotCount({ NINEBRAINS_GATE_SLOTS: '99' }, 16 * GIB, `${config}.missing`), 2);
  });
});

describe('a lease directory it cannot write (a sandboxed worker)', () => {
  /** One slot held by this process, in a directory nothing can be added to. */
  const sealed = () => {
    const dir = freshDir();
    acquireGateSlot(quiet(dir, { owner: { pid: process.pid, cwd: '/w' } }));
    chmodSync(dir, 0o500);
    return dir;
  };

  it('waits while every slot is held, then says it runs without a lease', async () => {
    const dir = sealed();
    const logs = [];
    let naps = 0;
    const sleep = () => {
      naps += 1;
      chmodSync(dir, 0o700);
      rmSync(join(dir, 'slot-0'));
      chmodSync(dir, 0o500);
    };
    try {
      const code = await runGated(['true'], {
        acquire: gate(dir, { owner: { pid: 999_999, cwd: '/w' }, sleep, log: (m) => logs.push(m) }),
      });
      assert.equal(code, 0);
      assert.equal(naps, 1);
      assert.match(logs.join('\n'), /cannot write/);
      assert.match(logs.join('\n'), /WITHOUT a lease/);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('says so when the directory cannot even be created', () => {
    const parent = freshDir();
    chmodSync(parent, 0o500);
    const logs = [];
    try {
      acquireGateSlot(quiet(join(parent, 'leases'), { log: (m) => logs.push(m) }))();
      assert.match(logs.join('\n'), /WITHOUT a gate slot/);
    } finally {
      chmodSync(parent, 0o700);
    }
  });
});

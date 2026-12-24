/**
 * Ninebrains: packaged-build smoke for the software factory H-10 fuses (C11, F1).
 *
 *   node --experimental-strip-types scripts/release/fuse-smoke.ts <path to the app executable>
 *
 * Launches the app with a throwaway HOME, profile and mock Keychain. It opens a window briefly.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const binary = process.argv[2];
if (!binary) throw new Error('usage: fuse-smoke.ts <app executable>');

const root = mkdtempSync(join(tmpdir(), 'nb-fuse-smoke-'));
const database = join(root, 'profile', 'emdash4.db');
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function launch(args: string[], env: Record<string, string> = {}) {
  const child = spawn(binary, args, {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      EMDASH_USER_DATA_DIR: join(root, 'profile'),
      NINEBRAINS_E2E: '1',
      ...env,
    },
    // fds 3 and 4 are what --remote-debugging-pipe would talk over.
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const run = { child, output: '' };
  child.stdout?.on('data', (d) => (run.output += d));
  child.stderr?.on('data', (d) => (run.output += d));
  return run;
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

async function stop(child: ChildProcess) {
  if (!exited(child)) child.kill('SIGKILL');
  await sleep(1000);
}

function listeningPorts(pid: number): string {
  try {
    return execFileSync('lsof', ['-nP', '-a', '-p', `${pid}`, '-iTCP', '-sTCP:LISTEN'], {
      encoding: 'utf8',
    });
  } catch {
    return ''; // lsof exits 1 when there is nothing to list
  }
}

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n${detail.slice(-2000)}`}`);
}

const DEBUGGER = /Debugger listening|DevTools listening/;

for (const flag of ['--remote-debugging-port=0', '--remote-debugging-pipe']) {
  const run = launch([flag]);
  await sleep(8000);
  check(`${flag} exits without starting`, run.child.exitCode === 1, run.output);
  check(`${flag} says why`, run.output.includes('remote-debugging switch'), run.output);
  check(`${flag} opens no devtools`, !DEBUGGER.test(run.output), run.output);
  check(`${flag} touches no database`, !existsSync(database), run.output);
  await stop(run.child);
}

for (const [name, args, env] of [
  ['--inspect=0', ['--inspect=0'], {}],
  ['NODE_OPTIONS=--inspect=0', [], { NODE_OPTIONS: '--inspect=0' }],
] as const) {
  const run = launch([...args], env);
  await sleep(10_000);
  check(`${name}: the app boots`, !exited(run.child), run.output);
  check(`${name}: opens no inspector`, !DEBUGGER.test(run.output), run.output);
  check(
    `${name}: listens on no inspector port`,
    !/:9229 /.test(listeningPorts(run.child.pid!)),
    listeningPorts(run.child.pid!)
  );
  await stop(run.child);
}

{
  const run = launch([]);
  await sleep(10_000);
  // The database and the worker's own prove main booted and `fork` still works.
  check(
    'plain launch boots',
    !exited(run.child) &&
      existsSync(database) &&
      existsSync(join(root, 'profile', 'conversations.db')),
    run.output
  );
  if (!exited(run.child)) run.child.kill('SIGUSR1');
  await sleep(3000);
  const ports = exited(run.child) ? '' : listeningPorts(run.child.pid!);
  check(
    'SIGUSR1 opens no inspector',
    !DEBUGGER.test(run.output) && !/:9229 /.test(ports),
    run.output
  );
  await stop(run.child);
}

console.log(
  'open ELECTRON_RUN_AS_NODE=1 still gives a REPL: runAsNode stays on (scripts/release/lib/fuses.ts)'
);
rmSync(root, { recursive: true, force: true, maxRetries: 5 });
process.exit(failures === 0 ? 0 : 1);

/**
 * Runs one command inside a host-wide gate slot (gate-slots.mjs, #158), so heavy work from many
 * agents and worktrees takes turns instead of swapping a 16 GB Mac until Ninebrains is killed.
 *
 *   node tooling/scripts/gated.mjs <command> [args...]
 *
 * No `--`: the first argument is the program. The child runs in its own process group; signals sent
 * here are forwarded to it, and the slot is released only after it has exited. After 90 minutes
 * (MAX_HOLD_MS) the child is stopped and this exits 124, so no command can keep a slot for good.
 */
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { acquireGateSlot, MAX_HOLD_MS } from './gate-slots.mjs';

export function runGated(
  argv,
  { acquire = acquireGateSlot, maxHoldMs = MAX_HOLD_MS, killGraceMs = 10_000, spawnOptions = {} } = {}
) {
  if (argv.length === 0) {
    console.error('usage: node tooling/scripts/gated.mjs <command> [args...]');
    return Promise.resolve(2);
  }
  const release = acquire({ log: console.error });
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', detached: true, ...spawnOptions });
    const signalGroup = (signal) => {
      try {
        process.kill(-child.pid, signal); // the command and everything it started
      } catch {
        child.kill(signal);
      }
    };
    const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of forwarded) process.on(signal, signalGroup);
    let expired = false;
    let killTimer;
    const holdTimer = setTimeout(() => {
      expired = true;
      console.error(`gated: held a gate slot for ${Math.round(maxHoldMs / 60_000)} min; stopping the command.`);
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => signalGroup('SIGKILL'), killGraceMs);
    }, maxHoldMs);
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(holdTimer);
      clearTimeout(killTimer);
      if (expired) signalGroup('SIGKILL'); // stragglers that ignored SIGTERM
      for (const signal of forwarded) process.removeListener(signal, signalGroup);
      release();
      resolve(expired ? 124 : code);
    };
    child.once('error', (error) => {
      console.error(`gated: ${error.message}`);
      finish(127);
    });
    child.once('close', (code, signal) =>
      finish(signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 1))
    );
  });
}

// realpath: ~/.claude/gate/gated.mjs may be a symlink to this file.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await runGated(process.argv.slice(2)));
}

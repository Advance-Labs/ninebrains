import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLiveChildProbe } from '@core/features/escalations/node/live-child';
import { StallWatchdog } from '@core/features/escalations/node/stall-watchdog';
import {
  isHoldingLease,
  processStartTime,
} from '@core/features/gates/node/capabilities/command-slots';

const MIN = 60_000;

// R3-19: the gate process is older than the session's last output, so the live-child check alone
// would not see it. Only its lease does.
describe.skipIf(process.platform === 'win32')('stall watchdog and gate leases', () => {
  let dir: string;
  let gate: ChildProcess;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stall-lease-'));
    mkdirSync(join(dir, 'waiting'));
    gate = spawn('sleep', ['60']);
  });

  afterEach(() => {
    gate.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  function watchdog() {
    return new StallWatchdog(
      createLiveChildProbe(
        {
          startTime: processStartTime,
          isHolding: (pid, start) => isHoldingLease(pid, start, dir),
        },
        {
          platform: 'darwin',
          listPanes: async () => '',
          descendants: async () => [
            { pid: gate.pid!, ppid: 1, startTime: 'Thu Jan 1 00:00:00 1970' },
          ],
          commands: async () => new Map(),
        }
      )
    );
  }

  const session = { conversationId: 'c1', pid: 10, lastOutputAt: Date.now() };
  const at = (minutes: number) => session.lastOutputAt + minutes * MIN;

  it.each(['waiting/entry', 'slot-0'])(
    'raises no stall in 40 minutes for a process with %s',
    async (file) => {
      const lease = { pid: gate.pid, start: processStartTime(gate.pid!) };
      writeFileSync(join(dir, file), JSON.stringify(lease));
      const dog = watchdog();
      for (const minutes of [0, 15, 30, 40]) {
        expect(await dog.check(at(minutes), [session])).toEqual(new Map());
      }
    }
  );

  it('still stalls a session that holds no lease', async () => {
    const dog = watchdog();
    await dog.check(at(0), [session]);
    expect((await dog.check(at(40), [session])).get('c1')).toBe('second');
  });
});

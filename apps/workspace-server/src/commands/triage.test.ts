import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFactoryRuntime } from '@emdash/core/runtimes/factory/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startTriage } from './triage';

const VERDICT = { action: 'draft', reason: 'asks', draftText: 'On it.', job: null };
const OUTPUT = [
  { type: 'system', subtype: 'init', tools: [], mcp_servers: [] },
  { type: 'result', is_error: false, total_cost_usd: 0.01, result: JSON.stringify(VERDICT) },
];

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nbt-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('triage command', () => {
  it('refuses to run as root', async () => {
    await expect(startTriage({ socketPath: join(dir, 't.sock'), uid: 0 })).rejects.toThrow(/root/);
  });

  it('answers the factory over a socket that only its owner and group can use', async () => {
    const claudePath = join(dir, 'claude');
    await writeFile(claudePath, `#!/bin/sh\ncat >/dev/null\ncat '${join(dir, 'out.json')}'\n`);
    await chmod(claudePath, 0o700);
    await writeFile(join(dir, 'out.json'), JSON.stringify(OUTPUT));
    const secretsDir = join(dir, 'secrets');
    await mkdir(secretsDir, { mode: 0o700 });
    await writeFile(join(secretsDir, 'claude-triage-token'), 'fixture-token\n', { mode: 0o600 });
    await mkdir(join(dir, 'state'));

    const socketPath = join(dir, 'run', 'triage.sock');
    const unit = await startTriage({ socketPath, secretsDir, claudePath });
    const factory = createFactoryRuntime({
      config: { stateDir: join(dir, 'state'), triageSocketPath: socketPath },
    });
    try {
      expect((await stat(socketPath)).mode & 0o777).toBe(0o660);
      const request = { rule: 'mention', container: 'o/r', fencedText: 'hi' };
      expect(await factory.triage.run(request)).toEqual({ success: true, data: VERDICT });
      expect(factory.monitor.status().triage).toMatchObject({ runsThisHour: 1, usdToday: 0.01 });
    } finally {
      await factory.dispose();
      await unit.dispose();
    }
  });
});

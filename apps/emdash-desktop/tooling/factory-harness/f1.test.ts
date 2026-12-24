/**
 * F1, stage B: the rows that need no real credential or host. The lane types (credential, secret
 * path, ssh key, MCP and `gh` limits) are `src/main/f1-credentials.test.ts`; the fuses and presence
 * helper are `src/main/host/{release-guard,presence}.test.ts`. STATUS.md lists what is left to U-1.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hasRemoteDebuggingSwitch } from '../../src/main/host/release-guard';
import { startFactoryWorld, type FactoryWorld } from './factory-world';

let world: FactoryWorld;
afterEach(async () => {
  await world?.dispose();
  world = undefined!;
});

const README = resolve(__dirname, '../../../../agents/plans/software-factory/briefs/README.md');

/** The pre-push check exactly as the brief publishes it, with fake `git` and `curl` on PATH. */
function prePush(login: string, scopes = ''): boolean {
  const script = /### Pre-push check[\s\S]*?```sh\n([\s\S]*?)```/.exec(
    readFileSync(README, 'utf8')
  )![1]!;
  const bin = mkdtempSync(join(tmpdir(), 'nb-prepush-'));
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool(
    'git',
    '[ "$1" = remote ] && echo https://github.com/o/r || { cat >/dev/null; echo password=t; }'
  );
  tool(
    'curl',
    `cat >/dev/null
while [ $# -gt 0 ]; do [ "$1" = -D ] && hdrs=$2; [ "$1" = -o ] && body=$2; shift; done
printf '{"login": "${login}"}' > "$body"
printf '${scopes ? `X-OAuth-Scopes: ${scopes}\\r\\n` : ''}' > "$hdrs"`
  );
  try {
    execFileSync('sh', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('F1 stage B', () => {
  it("passes the pre-push check only for nb-bot's fine-grained token", () => {
    expect(prePush('nb-bot')).toBe(true);
    expect(prePush('zordhalo')).toBe(false);
    expect(prePush('nb-bot', 'repo, workflow')).toBe(false);
  });

  it('exits a release build for either remote debugging switch, from any source', () => {
    const none = { hasSwitch: () => false };
    for (const name of ['remote-debugging-port=0', 'remote-debugging-pipe']) {
      expect(hasRemoteDebuggingSwitch(['app', `--${name}`], {}, none)).toBe(true);
      expect(
        hasRemoteDebuggingSwitch(['app'], { ELECTRON_EXTRA_LAUNCH_ARGS: `--${name}` }, none)
      ).toBe(true);
    }
    expect(hasRemoteDebuggingSwitch(['app'], {}, none)).toBe(false);
  });

  it('gives a maintainer written into the settings nothing without live admin', async () => {
    world = await startFactoryWorld();
    world.control.maintainers = ['mallory'];
    world.issues.open(1);
    world.issues.label(1, 'mallory');
    await world.app.intake.sync();

    expect(world.jobOf(1)).toMatchObject({ state: 'proposed', source: { trusted: false } });
    expect(world.runs).toEqual([]);
  });

  it('refuses Start on a proposal without presence', async () => {
    world = await startFactoryWorld();
    world.issues.open(1);
    world.issues.label(1, 'mallory');
    await world.app.intake.sync();
    const job = world.jobOf(1);
    world.control.present = false;

    expect(await world.app.intake.startProposal({ jobId: job.id, body: job.body })).toMatchObject({
      success: false,
      error: { type: 'presence' },
    });
    expect(world.job(job.id).state).toBe('proposed');
    expect(world.runs).toEqual([]);
  });
});

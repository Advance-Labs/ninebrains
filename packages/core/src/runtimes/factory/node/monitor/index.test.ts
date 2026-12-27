import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryEscalations } from '../../api/fakes/escalations';
import {
  createFakeAuditLog,
  createFakeSecretStore,
  createFakeTokenMinter,
  createFakeTriageModel,
} from '../../api/fakes/ports';
import {
  createInMemoryFleet,
  createInMemoryHeartbeat,
  createInMemoryProposals,
} from '../../api/fakes/services';
import type { MonitorConfig } from '../../api/monitor';
import { createMonitor } from './index';

const slackOn: MonitorConfig = {
  github: null,
  linear: null,
  slack: { channels: ['C1'], dmsAndMentionsOnly: true, sendAllowed: true },
};

let dir: string;
const cleanup: Array<() => unknown> = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nbm-'));
});
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  await rm(dir, { recursive: true, force: true });
});

function setup() {
  const clock = createManualClock(1_800_000_000_000);
  const audit = createFakeAuditLog();
  const base = { clock, config: { stateDir: dir }, audit };
  const escalations = createInMemoryEscalations({ ...base, onDigest: () => {} });
  const secrets = createFakeSecretStore();
  const request = vi.fn(async (_url: string | URL | Request) =>
    Response.json({ ok: true, bot_id: 'B1' })
  );
  const make = () => {
    const monitor = createMonitor(
      {
        ...base,
        escalations,
        fleet: createInMemoryFleet({ ...base, escalations }),
        heartbeat: createInMemoryHeartbeat(base),
        secrets,
        tokenMinter: createFakeTokenMinter(),
        proposals: createInMemoryProposals(),
        triage: createFakeTriageModel(),
      },
      { fetch: request as typeof fetch }
    );
    let disposed = false;
    const dispose = async () => {
      if (!disposed) await monitor.dispose();
      disposed = true;
    };
    cleanup.push(dispose);
    return { ...monitor, dispose };
  };
  const open = () => escalations.list().filter((e) => e.state === 'open');
  return { clock, audit, secrets, request, make, open };
}

describe('monitor', () => {
  it('stores the config, and audits a change but not a restart', async () => {
    const { audit, make } = setup();
    const first = make();
    first.configure(slackOn);
    await first.dispose();
    const second = make();
    expect(second.status().slack.enabled).toBe(true);
    expect(audit.entries.map((e) => e.type)).toEqual(['configure']);
  });

  it('lets a source send only after its bot identity is confirmed', async () => {
    const { secrets, make, open } = setup();
    await secrets.set('slack-bot-token', 'xoxb-fixture');
    const monitor = make();
    monitor.configure(slackOn);
    expect(monitor.config().slack?.sendAllowed).toBe(false);
    await vi.waitFor(() => expect(monitor.config().slack?.sendAllowed).toBe(true));
    expect(open()).toEqual([]);
  });

  it('turns sending off for a user token, with one host escalation until it is fixed', async () => {
    const { secrets, make, open } = setup();
    await secrets.set('slack-bot-token', 'xoxp-fixture');
    const monitor = make();
    monitor.configure(slackOn);
    await vi.waitFor(() => expect(open()).toHaveLength(1));
    monitor.configure(slackOn);
    await vi.waitFor(() => expect(monitor.status().slack.error).toBe('config'));
    expect(open()).toMatchObject([{ kind: 'host', dedupeKey: 'host:send-identity:slack' }]);
    expect(monitor.config().slack?.sendAllowed).toBe(false);
    // The settings form shows what was set, and why it does not send.
    expect(monitor.settings()).toMatchObject({
      config: { slack: { sendAllowed: true } },
      identities: { slack: 'mismatch' },
    });

    monitor.configure({ github: null, linear: null, slack: null });
    await vi.waitFor(() => expect(open()).toEqual([]));
  });

  it('checks again later when the identity could not be read', async () => {
    const { clock, secrets, request, make, open } = setup();
    await secrets.set('slack-bot-token', 'xoxb-fixture');
    request.mockRejectedValueOnce(new Error('offline'));
    const monitor = make();
    const schedule = vi.spyOn(clock, 'schedule');
    monitor.configure(slackOn);
    await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
    expect(monitor.config().slack?.sendAllowed).toBe(false);
    expect(open()).toEqual([]);
    await clock.advanceBy(10 * 60_000);
    await vi.waitFor(() => expect(monitor.config().slack?.sendAllowed).toBe(true));
  });
});

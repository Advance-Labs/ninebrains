import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { createFleet } from '.';
import {
  createInMemoryFactoryRuntime,
  type FactoryRuntime,
  type FleetPublish,
  type FleetRow,
  type FleetSignals,
  type MonitorStatus,
} from '../../api';
import { permissionInput } from '../../testing/rules';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-fleet-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const quiet: FleetSignals = { job: null, agent: null, landing: null, stall: null };
const running = { state: 'running' as const, proposed: false };
const row = (id: string, signals: Partial<FleetSignals> = {}): FleetRow => ({
  id,
  name: `name of ${id}`,
  activity: '',
  group: 'done',
  signal: 'live',
  sinceMs: 0,
  signals: { ...quiet, ...signals },
  pr: null,
  diff: null,
  tier: null,
  escalationIds: [],
  sourceDeviceId: 'mac',
  receivedAt: null,
});
const unpaused = { paused: false, reason: null, at: null, source: null };
const publication = (rows: FleetRow[], pause: FleetPublish['pause'] = unpaused): FleetPublish => ({
  rows,
  idleMs: 5_000,
  pause,
});

function host(stateDir = tempDir(), clock = new ManualClock(1_000_000)) {
  let capped: Array<'github' | 'linear' | 'slack' | 'triage'> | Error = [];
  const runtime: FactoryRuntime = createInMemoryFactoryRuntime({
    clock,
    config: { stateDir },
    parts: {
      fleet: (deps) =>
        createFleet({
          ...deps,
          monitorStatus: () => {
            if (capped instanceof Error) throw capped;
            const status = structuredClone(runtime.monitor.status()) as MonitorStatus;
            for (const source of capped) status[source].capped = true;
            return status;
          },
        }),
    },
  });
  const publish = (rows: FleetRow[], pause?: FleetPublish['pause']) =>
    runtime.fleet.publish('mac', publication(rows, pause));
  const lines = () => runtime.fleet.digest(0).map((l) => `${l.kind} ${l.subjectKey}`);
  return {
    stateDir,
    clock,
    runtime,
    publish,
    lines,
    cap: (next: typeof capped) => (capped = next),
  };
}

describe('host fleet', () => {
  it('re-derives the group, ignoring what the desktop sent', () => {
    const h = host();
    h.publish([row('t1', { job: { state: 'blocked', proposed: false } })]);
    expect(h.runtime.fleet.rows()[0]).toMatchObject({ group: 'needs_you', signal: 'live' });
    expect(h.runtime.fleet.counts()).toMatchObject({ needs_you: 1, done: 0 });
  });

  it('turns rows no_signal after 60 s by the host clock, with one offline line', async () => {
    const h = host();
    const published = await h.runtime.escalations.publish(
      { role: 'desktop', deviceId: 'mac' },
      permissionInput()
    );
    if (!published.success) throw new Error(published.error.type);
    const { id } = published.data;
    const rows = [
      row('task-1', { job: running }),
      row('job:2', { job: { state: 'verifying', proposed: false } }),
      row('t3'),
    ];
    h.publish(rows);
    const opened = h.runtime.escalations.open('phone', id);
    if (!opened.success) throw new Error(opened.error.type);
    const answered = await h.runtime.escalations.answer(
      { role: 'desktop', deviceId: 'mac' },
      {
        proof: null,
        binding: {
          requestId: id,
          choiceId: 'allow-once',
          bindingHash: opened.data.escalation.bindingHash,
          revision: 0,
          deviceId: 'mac',
          expiresAt: opened.data.nonce.expiresAt,
          nonce: opened.data.nonce.nonce,
        },
      },
      async () => true
    );
    expect(answered.success).toBe(true);

    await h.clock.advanceBy(60_000);
    expect(h.runtime.fleet.rows()[0]).toMatchObject({ signal: 'live' });
    expect(h.lines()).toEqual([]);

    await h.clock.advanceBy(1);
    // The fleet's own timer wrote the line, with no read in between.
    expect(h.lines()).toEqual(['desktop_offline desktop']);
    expect(h.runtime.fleet.digest(0)[0]).toMatchObject({
      title: 'Desktop offline with 2 factory jobs in flight',
      quote: 'name of task-1\nname of job:2',
    });
    expect(h.runtime.fleet.rows()[0]).toMatchObject({
      group: 'working',
      signal: 'no_signal',
      activity: 'answered, waiting for the desktop',
      escalationIds: [id],
    });

    await h.clock.advanceBy(30 * 60_000);
    expect(h.lines()).toEqual(['desktop_offline desktop']);

    h.publish(rows);
    await h.clock.advanceBy(61_000);
    expect(h.lines()).toEqual(['desktop_offline desktop', 'desktop_offline desktop']);
  });

  it('writes blocked, stall, paused, budget and cap lines once per subject, none for ready', async () => {
    const h = host();
    const rows = [
      row('job:1', { job: { state: 'blocked', proposed: false } }),
      row('t2', { job: { state: 'failed', proposed: false } }),
      row('t3', { landing: { state: 'needs_human', ci: 'red' } }),
      row('t4', {
        agent: { status: 'working', notificationType: null, seen: false },
        stall: 'first',
      }),
      row('t5', { landing: { state: 'ready', ci: 'green' } }),
      row('t6', { job: { state: 'blocked', proposed: true } }),
    ];
    const pause = { paused: true, reason: 'over budget', at: 1, source: 'budget' as const };
    const expected = [
      'blocked job:1',
      'blocked task:t2',
      'blocked task:t3',
      'stall task:t4',
      'paused pause',
      'budget pause',
      'cap cap:github',
      'cap cap:triage',
    ];
    h.cap(['github', 'triage']);
    h.publish(rows, pause);
    h.publish(rows, pause);
    expect(h.lines()).toEqual(expected);

    // A condition that cleared and came back is a new episode.
    h.publish([row('job:1', { job: running })]);
    h.publish([row('job:1', { job: { state: 'blocked', proposed: false } })]);
    expect(h.lines()).toEqual([...expected, 'blocked job:1']);
  });

  it('notices a cap on the runtime tick, with no desktop', () => {
    const h = host();
    h.cap(['slack']);
    h.runtime.tick();
    h.runtime.tick();
    expect(h.lines()).toEqual(['cap cap:slack']);
  });

  it('survives a monitor status that throws, and forgets no cap over it', () => {
    const h = host();
    h.cap(['slack']);
    h.runtime.tick();
    h.cap(new Error('the disk probe failed'));
    expect(() => h.runtime.tick()).not.toThrow();
    // Still the same episode, so no second line for it, and the next tick works.
    h.cap(['slack', 'github']);
    h.runtime.tick();
    expect(h.lines()).toEqual(['cap cap:slack', 'cap cap:github']);
  });

  it('keeps the publication and what it already wrote across a restart', async () => {
    const before = host();
    const rows = [row('job:1', { job: { state: 'blocked', proposed: false } })];
    before.publish(rows);
    await before.runtime.dispose();

    const after = host(before.stateDir, new ManualClock(before.clock.now() + 10_000));
    expect(after.runtime.fleet.rows()).toEqual([
      expect.objectContaining({ id: 'job:1', signal: 'live', receivedAt: before.clock.now() }),
    ]);
    expect(after.runtime.fleet.desktopActiveAt()).toBe(before.clock.now() - 5_000);
    after.publish(rows);
    expect(after.lines()).toEqual(['blocked job:1']);
    await after.runtime.dispose();

    const late = host(before.stateDir, new ManualClock(after.clock.now() + 3_600_000));
    await late.clock.advanceBy(0);
    expect(late.lines()).toEqual(['blocked job:1', 'desktop_offline desktop']);
    expect(late.runtime.fleet.rows()[0]).toMatchObject({
      group: 'needs_you',
      signal: 'no_signal',
    });
    expect(late.runtime.fleet.counts()).toMatchObject({ needs_you: 1, working: 0 });
  });
});

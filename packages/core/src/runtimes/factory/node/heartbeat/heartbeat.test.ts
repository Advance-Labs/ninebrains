import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@emdash/shared';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createHeartbeat, DEAD_MAN_PERIOD_MS } from '.';
import type { Device, PushPayload } from '../../api/devices';
import { createInMemoryFactoryRuntime, inMemoryFactoryParts } from '../../api/in-memory';
import { HOST_CHECKS, type MonitorStatus, type TailnetStatus } from '../../api/monitor';
import type { FactoryRuntime } from '../../api/runtime';
import { createAudit } from '../audit';
import { createEscalations } from '../escalations';
import { createFleet } from '../fleet';
import { hostProbes, type HostProbes } from './probes';

const URL_ = 'https://dead.test/abc';
const GIB = 1024 ** 3;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Monday 2026-12-21 12:00 UTC (07:00 in Toronto). */
const START = Date.UTC(2026, 11, 21, 12);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function phone(over: Partial<Device> = {}): Device {
  return {
    id: 'p1',
    role: 'phone',
    label: 'phone',
    tokenHash: null,
    credential: { type: 'ed25519', publicKey: 'k' },
    pushSubscription: { endpoint: 'https://web.push.apple.com/x', p256dh: 'p', auth: 'a' },
    lastTestPushAckAt: null,
    activatedAt: START - 30 * DAY,
    createdAt: START - 30 * DAY,
    lastSeenAt: START,
    revokedAt: null,
    ...over,
  };
}

function harness(dir = stateDir(), clock = new ManualClock(START)) {
  const sent: string[] = [];
  const pushed: PushPayload[] = [];
  const world = {
    disk: { root: 100 * GIB, state: 10 * GIB },
    tailnet: 'ok' as 'ok' | 'stopped' | 'stale' | 'missing',
    rebootSince: null as number | null,
    lockAt: START,
    devServer: true,
    phones: [] as Device[],
    healthy: true,
    status: null as null | ((status: MonitorStatus) => void),
    deadManDown: false,
    pushDown: false,
  };
  const probes: HostProbes = {
    diskFreeBytes: (path) => {
      if (!world.healthy) throw new Error('disk gone');
      return path === '/' ? world.disk.root : world.disk.state;
    },
    tailnetStatus: (): TailnetStatus | null =>
      world.tailnet === 'missing'
        ? null
        : {
            at: world.tailnet === 'stale' ? clock.now() - 10 * MIN : clock.now(),
            backendState: world.tailnet === 'stopped' ? 'Stopped' : 'Running',
            tagged: true,
            keyExpired: false,
            serveMappingPresent: true,
          },
    rebootRequiredSince: () => world.rebootSince,
    versionsLockAt: () => world.lockAt,
    devServerActive: () => world.devServer,
    request: async (url) => {
      if (world.deadManDown) throw new Error('offline');
      sent.push(url);
    },
  };
  let heartbeat!: ReturnType<typeof createHeartbeat>;
  const runtime: FactoryRuntime = createInMemoryFactoryRuntime({
    clock,
    config: { stateDir: dir, deadManUrl: URL_ },
    parts: {
      audit: createAudit,
      escalations: createEscalations,
      fleet: createFleet,
      push: () => ({
        applicationServerKey: async () => null,
        async send(_sub, payload) {
          pushed.push(payload);
          return world.pushDown ? err('network' as const) : ok();
        },
      }),
      devices: (deps) => ({ ...inMemoryFactoryParts.devices(deps), list: () => world.phones }),
      heartbeat: (deps) =>
        (heartbeat = createHeartbeat(
          {
            ...deps,
            monitorStatus: () => {
              const status = deps.monitorStatus();
              world.status?.(status);
              return status;
            },
          },
          probes
        )),
    },
  });
  cleanups.push(() => runtime.dispose());

  /** Advances a period at a time, letting each check finish. */
  const advance = async (ms: number) => {
    const end = clock.now() + ms;
    while (clock.now() < end) {
      await clock.advanceBy(Math.min(DEAD_MAN_PERIOD_MS, end - clock.now()));
      await heartbeat.settled();
    }
  };
  const periods = (n: number) => advance(n * DEAD_MAN_PERIOD_MS);
  const hostAlarms = () =>
    runtime.escalations.list().filter((e) => e.kind === 'host' && e.state === 'open');
  const digest = () => runtime.fleet.digest(0).filter((item) => item.kind === 'host');
  /** What delivery does in the weekly slot: one `test` push to every subscribed phone. */
  const testPush = async () => {
    for (const { pushSubscription } of world.phones) {
      await runtime.push.send(
        pushSubscription!,
        { v: 1, kind: 'test', count: 0, ref: 'r' },
        { urgency: 'normal', ttlSec: 60 }
      );
    }
  };
  return {
    runtime,
    heartbeat,
    clock,
    world,
    sent,
    pushed,
    advance,
    periods,
    hostAlarms,
    digest,
    testPush,
    dir,
  };
}

/** The host is down for `ms`. Days pass without running a check for every 5 minutes of them. */
async function restartAfter(h: H, ms: number): Promise<H> {
  await h.runtime.dispose();
  cleanups.pop();
  await h.clock.advanceBy(ms);
  const next = harness(h.dir, h.clock);
  next.world.phones = h.world.phones;
  return next;
}

const source = (over: Partial<MonitorStatus['github']> = {}): MonitorStatus['github'] => ({
  enabled: true,
  paused: false,
  lastPollAt: null,
  lastOkAt: null,
  effectiveIntervalMs: MIN,
  error: null,
  capped: false,
  ...over,
});

type World = ReturnType<typeof harness>['world'];
type H = ReturnType<typeof harness>;

/** A source that polls fine right now, then `over`. */
const github = (h: H, over: () => Partial<MonitorStatus['github']>) => (status: MonitorStatus) => {
  status.github = source({ lastPollAt: h.clock.now(), lastOkAt: h.clock.now(), ...over() });
};

const liveness: Array<[string, string, (h: H) => void, (w: World) => void]> = [
  [
    'a rejected source credential',
    'credential_rejected:linear-api-key',
    (h) => {
      h.world.status = (s) => {
        s.linear = source({ lastOkAt: h.clock.now(), error: 'auth_expired' });
      };
    },
    (w) => (w.status = null),
  ],
  [
    'an expired triage credential',
    'credential_rejected:claude-triage-token',
    (h) => (h.world.status = (s) => (s.triage.error = 'auth_expired')),
    (w) => (w.status = null),
  ],
  [
    'a root filesystem under 10 GB',
    'disk_low',
    (h) => (h.world.disk.root = 9 * GIB),
    (w) => (w.disk.root = 100 * GIB),
  ],
  [
    'a state filesystem under 1 GB',
    'disk_low',
    (h) => (h.world.disk.state = GIB / 2),
    (w) => (w.disk.state = 10 * GIB),
  ],
  [
    'tailscaled stopped',
    'tailnet_down',
    (h) => (h.world.tailnet = 'stopped'),
    (w) => (w.tailnet = 'ok'),
  ],
  [
    'a stale tailnet-status.json',
    'tailnet_down',
    (h) => (h.world.tailnet = 'stale'),
    (w) => (w.tailnet = 'ok'),
  ],
  [
    'a missing tailnet-status.json',
    'tailnet_down',
    (h) => (h.world.tailnet = 'missing'),
    (w) => (w.tailnet = 'ok'),
  ],
  [
    'a source silent for an hour',
    'source_silent',
    (h) => {
      h.world.status = (s) => {
        s.slack = source({ lastOkAt: START - 2 * HOUR });
      };
    },
    (w) => (w.status = null),
  ],
];

describe('liveness checks', () => {
  it('pings while healthy', async () => {
    const h = harness();
    await h.periods(3);
    expect(h.sent.length).toBeGreaterThan(1);
    expect(new Set(h.sent)).toEqual(new Set([URL_]));
    expect(h.heartbeat.current()).toMatchObject({ deadMan: 'ok', paused: false });
    expect(h.hostAlarms()).toEqual([]);
  });

  it.each(liveness)('%s', async (_name, key, breakIt, fix) => {
    const h = harness();
    // Long enough for a silent source to count from when it was first seen.
    breakIt(h);
    if (key === 'source_silent') await h.advance(HOUR + DEAD_MAN_PERIOD_MS);
    else await h.heartbeat.check();
    expect([...new Set(h.sent)]).toEqual([URL_]);
    expect(h.hostAlarms()).toEqual([]);

    await h.periods(2);
    expect(h.sent.at(-1)).toBe(`${URL_}/fail?reason=${encodeURIComponent(key)}`);
    expect(h.hostAlarms().map((e) => e.dedupeKey)).toEqual([`host:${key}`]);
    await h.periods(2);
    expect(h.hostAlarms()).toHaveLength(1);

    fix(h.world);
    await h.heartbeat.check();
    expect(h.sent.at(-1)).toContain('/fail'); // one pass is not recovery
    await h.heartbeat.check();
    expect(h.sent.at(-1)).toBe(URL_);
    const all = h.runtime.escalations.list();
    expect(all).toMatchObject([{ state: 'retracted', retractReason: 'resolved' }]);
  });

  it('sends nothing at all when the server is unhealthy', async () => {
    const h = harness();
    h.world.healthy = false;
    await h.periods(3);
    expect(h.sent).toEqual([]);
    expect(h.heartbeat.current().deadMan).toBe('fail');
  });

  it('sends no request without a URL', async () => {
    const h = harness();
    const bare = createInMemoryFactoryRuntime({
      clock: h.clock,
      config: { stateDir: stateDir() },
      parts: {
        heartbeat: (deps) => createHeartbeat(deps, { ...hostProbes(deps.config), request: fail }),
      },
    });
    cleanups.push(() => bare.dispose());
    await h.advance(3 * DEAD_MAN_PERIOD_MS);
    expect(bare.heartbeat.current().deadMan).toBe('unset');
  });

  it('does not claim a ping that did not land', async () => {
    const h = harness();
    h.world.deadManDown = true;
    await h.periods(2);
    expect(h.heartbeat.current().lastDeadManAt).toBeNull();
  });

  it('raises one escalation per rejected secret, seen by the minter and the push sender', async () => {
    const h = harness();
    h.heartbeat.noteCredential('github-sentinel-app.pem', true);
    h.heartbeat.noteCredential('vapid-private.jwk', true);
    await h.periods(3);
    expect(h.hostAlarms().map((e) => e.dedupeKey)).toEqual([
      'host:credential_rejected:github-sentinel-app.pem',
      'host:credential_rejected:vapid-private.jwk',
    ]);
    h.heartbeat.noteCredential('vapid-private.jwk', false);
    await h.periods(2);
    expect(h.hostAlarms()).toHaveLength(1);
  });

  it('reports phones without a subscription only after 24 hours, and pushes nothing', async () => {
    let h = harness();
    h.world.phones = [phone({ pushSubscription: null })];
    await h.periods(1);
    h = await restartAfter(h, 23 * HOUR);
    await h.periods(3);
    expect([...new Set(h.sent)]).toEqual([URL_]);
    h = await restartAfter(h, HOUR);
    await h.periods(3);
    expect(h.sent.at(-1)).toContain('/fail?reason=push_broken');
    expect(h.hostAlarms()).toHaveLength(1);
    expect(h.hostAlarms()[0]).toMatchObject({ kind: 'host' });
    expect(h.pushed).toEqual([]);
  });

  it('reports a delivered test push nobody acked for 24 hours', async () => {
    let h = harness();
    h.world.phones = [phone({ lastTestPushAckAt: START - 6 * DAY })];
    await h.testPush();
    h = await restartAfter(h, 23 * HOUR);
    await h.periods(3);
    expect([...new Set(h.sent)]).toEqual([URL_]);
    h = await restartAfter(h, HOUR);
    await h.periods(3);
    expect(h.sent.at(-1)).toContain('/fail?reason=push_broken');
    h.world.phones = [phone({ lastTestPushAckAt: h.clock.now() })];
    await h.periods(2);
    expect(h.sent.at(-1)).toBe(URL_);
  });

  it('keeps the alarm when the next weekly test goes out unacked too', async () => {
    let h = harness();
    h.world.phones = [phone()];
    await h.testPush();
    h = await restartAfter(h, 7 * DAY);
    await h.testPush();
    await h.periods(3);
    expect(h.sent.at(-1)).toContain('/fail?reason=push_broken');
  });

  it('is content while one phone acks', async () => {
    let h = harness();
    const other = { endpoint: 'https://web.push.apple.com/y', p256dh: 'p', auth: 'a' };
    h.world.phones = [phone(), phone({ id: 'p2', pushSubscription: other })];
    await h.testPush();
    h.world.phones[1]!.lastTestPushAckAt = START;
    h = await restartAfter(h, 7 * DAY);
    // The second phone has a new test to ack; the first still owes last week's.
    await h.testPush();
    await h.periods(3);
    expect([...new Set(h.sent)]).toEqual([URL_]);
  });

  /** An active phone that acked last week's test, and a slot in which this week's did not arrive. */
  const undelivered: Array<[string, (h: H) => Promise<void>]> = [
    ['the host was down over the slot', async () => {}],
    [
      'the phone subscribed again after the slot',
      async (h) => {
        await h.testPush();
        const endpoint = 'https://web.push.apple.com/new';
        h.world.phones = [phone({ pushSubscription: { endpoint, p256dh: 'p', auth: 'a' } })];
      },
    ],
    [
      'every send in the slot failed',
      async (h) => {
        h.world.pushDown = true;
        await h.testPush();
      },
    ],
    [
      'the slot fell in a Pause',
      async (h) => {
        h.heartbeat.pause('d1', 'away');
        await h.testPush();
        h.heartbeat.resume('d1');
      },
    ],
  ];
  it.each(undelivered)('expects no ack when %s', async (_name, slot) => {
    let h = harness();
    h.world.phones = [phone({ lastTestPushAckAt: START - 6 * DAY })];
    await h.periods(1);
    await slot(h);
    h = await restartAfter(h, 3 * DAY); // Thursday: the slot was Tuesday 11:00
    await h.periods(3);
    expect([...new Set(h.sent)]).toEqual([URL_]);
    expect(h.hostAlarms()).toEqual([]);
  });

  it('leaves a foreign host escalation alone', async () => {
    const h = harness();
    await h.runtime.escalations.publish(
      { role: 'host', deviceId: null },
      {
        kind: 'host',
        title: 'Send identity',
        body: 'Mismatch.',
        untrustedText: null,
        subject: { projectId: null, taskId: null, jobId: null, conversationId: null, url: null },
        bound: { type: 'subject', key: 'host:send_identity:slack' },
        recommended: null,
        dedupeKey: 'host:send_identity:slack',
      }
    );
    await h.periods(2);
    expect(h.hostAlarms().map((e) => e.dedupeKey)).toEqual(['host:send_identity:slack']);
  });

  it('leaves a paused source out', async () => {
    const h = harness();
    h.world.status = (s) => (s.github = source({ paused: true, lastOkAt: START - DAY }));
    await h.advance(3 * HOUR);
    expect([...new Set(h.sent)]).toEqual([URL_]);
    expect(h.digest()).toEqual([]);
  });

  it('keeps an alarm across a restart and retracts it on recovery', async () => {
    const h = harness();
    h.world.disk.state = 0;
    await h.periods(3);
    await h.runtime.dispose();
    cleanups.pop();
    const next = harness(h.dir, h.clock);
    next.world.disk.state = 0;
    await next.heartbeat.check();
    expect(next.sent.at(-1)).toContain('/fail?reason=disk_low');
    expect(next.hostAlarms()).toHaveLength(1);
    next.world.disk.state = 10 * GIB;
    await next.periods(2);
    expect(next.hostAlarms()).toEqual([]);
  });
});

const degraded: Array<[string, string, (h: H) => void]> = [
  [
    'push send failures',
    'push_send_failing',
    (h) => (h.world.status = (s) => (s.push.consecutiveFailures = 3)),
  ],
  [
    'a rate-limited triage',
    'triage_failing',
    (h) => (h.world.status = (s) => (s.triage.error = 'rate_limited')),
  ],
  [
    'a source error younger than an hour',
    'source_error_recent',
    (h) => (h.world.status = github(h, () => ({ error: 'network' }))),
  ],
  [
    'a source behind three intervals',
    'source_behind',
    (h) => (h.world.status = github(h, () => ({ lastPollAt: h.clock.now() - 4 * MIN }))),
  ],
  [
    'a reboot required for a week',
    'reboot_required',
    (h) => (h.world.rebootSince = START - 8 * DAY),
  ],
  ['a versions lock over 60 days', 'versions_lock_old', (h) => (h.world.lockAt = START - 61 * DAY)],
  ['an inactive dev server', 'dev_server_inactive', (h) => (h.world.devServer = false)],
];

describe('degraded checks', () => {
  it.each(degraded)('%s is one digest line, never a page', async (_name, key, breakIt) => {
    const h = harness();
    breakIt(h);
    await h.advance(HOUR);
    expect([...new Set(h.sent)]).toEqual([URL_]);
    expect(h.hostAlarms()).toEqual([]);
    expect(h.digest().map((item) => item.subjectKey)).toEqual([key]);
  });

  it('writes no reboot line in the first week', async () => {
    const h = await restartAfter(harness(), 6 * DAY);
    h.world.rebootSince = START;
    await h.periods(3);
    expect(h.digest()).toEqual([]);
    expect(h.heartbeat.host().rebootRequiredSince).toBe(START);
  });

  it('covers every row of the table', () => {
    const covered = [
      ...liveness.map(([, key]) => key.split(':')[0]),
      ...degraded.map(([, k]) => k),
    ];
    // `server_unhealthy` and `push_broken` have their own tests above.
    expect(new Set([...covered, 'server_unhealthy', 'push_broken'])).toEqual(
      new Set(Object.keys(HOST_CHECKS))
    );
  });
});

describe('a silent triage', () => {
  it('raises one in-app escalation after 24 hours, without /fail', async () => {
    let h = harness();
    const down: World['status'] = (s) => (s.triage.error = 'unavailable');
    h.world.status = down;
    await h.periods(1);
    h = await restartAfter(h, 23 * HOUR);
    h.world.status = down;
    await h.periods(3);
    expect(h.hostAlarms()).toEqual([]);
    h = await restartAfter(h, HOUR);
    h.world.status = down;
    await h.periods(3);
    expect(h.hostAlarms().map((e) => e.dedupeKey)).toEqual(['host:triage_down']);
    expect([...new Set(h.sent)]).toEqual([URL_]);
    h.world.status = null;
    await h.periods(1);
    expect(h.hostAlarms()).toEqual([]);
  });
});

describe('Pause', () => {
  it('stops pushes and polling, is audited and survives a restart', async () => {
    const h = harness();
    h.runtime.heartbeat.pause('d1', 'holiday');
    expect(h.runtime.monitor.status().github.paused).toBe(true);
    expect(h.runtime.monitor.status().host.paused).toBe(true);
    await h.runtime.dispose();
    cleanups.pop();

    const next = harness(h.dir, h.clock);
    expect(next.runtime.heartbeat.current().paused).toBe(true);
    next.runtime.heartbeat.resume('d1');
    expect(next.runtime.heartbeat.current().paused).toBe(false);
    const audit = readFileSync(join(h.dir, 'audit', 'audit.jsonl'), 'utf8');
    expect(audit).toContain('"type":"pause","deviceId":"d1"');
    expect(audit).toContain('"type":"resume"');
  });
});

describe('host status', () => {
  it('is what monitor.status reports', () => {
    const h = harness();
    h.world.lockAt = START - 3 * DAY;
    expect(h.runtime.monitor.status().host).toEqual({
      version: '0.0.0',
      apiVersion: '1.0',
      schemaVersion: 1,
      paused: false,
      rebootRequiredSince: null,
      diskFreeBytes: 10 * GIB,
      versionsLockAgeDays: 3,
      tailnet: 'ok',
      devServerActive: true,
    });
  });

  it('reads the real files', () => {
    const dir = stateDir();
    const probes = hostProbes(
      { stateDir: dir },
      { rebootRequired: join(dir, 'reboot'), versionsLock: join(dir, 'lock'), cgroup: dir }
    );
    expect(probes.tailnetStatus()).toBeNull();
    expect(probes.rebootRequiredSince()).toBeNull();
    expect(probes.versionsLockAt()).toBeNull();
    expect(probes.devServerActive()).toBe(false);
    writeFileSync(join(dir, 'tailnet-status.json'), '{"at":1}');
    expect(probes.tailnetStatus()).toBeNull();
    writeFileSync(join(dir, 'reboot'), '');
    expect(probes.rebootRequiredSince()).toBeGreaterThan(0);
    expect(probes.diskFreeBytes(dir)).toBeGreaterThan(0);
  });
});

async function fail(): Promise<never> {
  throw new Error('no request expected');
}

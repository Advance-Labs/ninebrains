import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createHeartbeat, DEAD_MAN_PERIOD_MS } from '.';
import type { Device } from '../../api/devices';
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
  return { runtime, heartbeat, clock, world, sent, advance, periods, hostAlarms, digest, dir };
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
    const h = harness();
    h.world.phones = [phone({ pushSubscription: null })];
    await h.advance(23 * HOUR);
    expect([...new Set(h.sent)]).toEqual([URL_]);
    await h.advance(HOUR + 3 * DEAD_MAN_PERIOD_MS);
    expect(h.sent.at(-1)).toContain('/fail?reason=push_broken');
    expect(h.hostAlarms()).toHaveLength(1);
    expect(h.hostAlarms()[0]).toMatchObject({ kind: 'host' });
    expect((h.runtime.push as unknown as { sent?: unknown[] }).sent ?? []).toEqual([]);
  });

  it('reports a weekly test push nobody acked for 24 hours', async () => {
    const h = harness();
    // The slot is Tuesday 11:00 Toronto = 2026-12-22 16:00 UTC.
    const slot = Date.UTC(2026, 11, 22, 16);
    h.world.phones = [phone({ lastTestPushAckAt: slot - 7 * DAY + MIN })];
    await h.advance(slot + 23 * HOUR - h.clock.now());
    expect([...new Set(h.sent)]).toEqual([URL_]);
    await h.advance(slot + DAY + 3 * DEAD_MAN_PERIOD_MS - h.clock.now());
    expect(h.sent.at(-1)).toContain('/fail?reason=push_broken');
    h.world.phones = [phone({ lastTestPushAckAt: slot + MIN })];
    await h.periods(2);
    expect(h.sent.at(-1)).toBe(URL_);
  });

  it('expects no test push for a slot that fell in a Pause', async () => {
    const h = harness();
    h.world.phones = [phone()];
    h.world.phones[0]!.lastTestPushAckAt = START - 5 * DAY; // after last week's slot
    h.heartbeat.pause('d1', 'away');
    await h.advance(START + 3 * DAY - h.clock.now());
    h.heartbeat.resume('d1');
    await h.periods(3);
    expect([...new Set(h.sent)]).toEqual([URL_]);
  });

  /** The slot is Tuesday 11:00 Toronto = 2026-12-22 16:00 UTC. */
  const pauses: Array<[string, Array<[number, 'pause' | 'resume']>]> = [
    [
      'a repeated pause',
      [
        [0, 'pause'],
        [3, 'pause'],
      ],
    ],
    [
      'a later second pause',
      [
        [0, 'pause'],
        [2, 'resume'],
        [3, 'pause'],
      ],
    ],
    [
      'a stray resume before a later pause',
      [
        [0, 'pause'],
        [2, 'resume'],
        [3, 'resume'],
        [3, 'pause'],
      ],
    ],
  ];
  it.each(pauses)('still expects no test push after %s', async (_name, steps) => {
    const h = harness();
    h.world.phones = [phone({ lastTestPushAckAt: START - 5 * DAY })];
    for (const [day, step] of steps) {
      await h.advance(START + day * DAY - h.clock.now());
      if (step === 'pause') h.heartbeat.pause('d1', 'away');
      else h.heartbeat.resume('d1');
    }
    await h.advance(START + 5 * DAY - h.clock.now());
    expect([...new Set(h.sent)]).toEqual([URL_]);
  });

  it('keeps every covered slot a check can still ask about', async () => {
    const h = harness();
    h.world.phones = [phone({ lastTestPushAckAt: START - 5 * DAY })];
    h.heartbeat.pause('d1', 'away');
    // Resumed just after the second slot: checks still look at the first for a day.
    await h.advance(START + 8 * DAY + 6 * HOUR - h.clock.now());
    h.heartbeat.resume('d1');
    await h.periods(3);
    expect([...new Set(h.sent)]).toEqual([URL_]);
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
    const h = harness();
    h.world.rebootSince = START;
    await h.advance(6 * DAY);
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
    const h = harness();
    h.world.status = (s) => (s.triage.error = 'unavailable');
    await h.advance(23 * HOUR);
    expect(h.hostAlarms()).toEqual([]);
    await h.advance(2 * HOUR);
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

/**
 * Owner: E-06 (heartbeat, dead-man, Pause, host alarms), contracts §3.5.
 *
 * One `check` per dead-man period. A liveness check alarms after two failing periods and clears after
 * two passing ones; `HOST_CHECKS` is the only paging policy. Pause, the streaks and the rejected
 * credentials live in `factory.db`, so a restart neither unpauses nor forgets an alarm.
 */
import { createEmitter } from '@emdash/shared';
import type { TimerHandle } from '@emdash/shared/scheduling';
import { FACTORY_API_VERSION } from '../../api/contract';
import type { Device } from '../../api/devices';
import type { DigestItem } from '../../api/events';
import {
  HOST_CHECKS,
  HOST_TZ,
  TEST_PUSH_SLOT,
  type Heartbeat,
  type MonitorStatus,
} from '../../api/monitor';
import type { SecretName, SecretStore } from '../../api/ports';
import type {
  DeviceService,
  EscalationService,
  FleetService,
  HeartbeatService,
  ServiceDeps,
} from '../../api/services';
import { openFactoryDb } from '../db';
import { hostProbes, type HostProbes } from './probes';

export const DEAD_MAN_PERIOD_MS = 5 * 60_000;
const FIRST_CHECK_MS = 30_000;
const PERIODS_TO_CHANGE = 2;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GIB = 1024 ** 3;
const MIN_ROOT_FREE = 10 * GIB;
const MIN_STATE_FREE = GIB;
/** One period plus the writer's jitter. */
const TAILNET_STALE_MS = DEAD_MAN_PERIOD_MS + MINUTE;
const SOURCE_SILENT_MS = HOUR;
const REBOOT_DIGEST_AFTER_MS = 7 * DAY;
const VERSIONS_LOCK_OLD_MS = 60 * DAY;
/** Not in the table: an in-app alarm that never reaches the dead-man. */
const TRIAGE_DOWN = 'triage_down';

type Check = keyof typeof HOST_CHECKS;

const sources = ['github', 'linear', 'slack'] as const;
const sourceSecrets = {
  github: 'github-sentinel-app.pem',
  linear: 'linear-api-key',
  slack: 'slack-bot-token',
} as const satisfies Record<(typeof sources)[number], SecretName>;

interface State {
  paused: boolean;
  pausedAt: number | null;
  /** Weekly test slots an ended Pause covered. */
  skippedSlots: number[];
  streaks: Record<string, { fails: number; passes: number; alarmed: boolean }>;
  /** Secrets the minter or the push sender last saw refused. */
  rejected: SecretName[];
  /** When each still-running condition was first seen. */
  since: Record<string, number>;
  /** Degraded checks that already have their digest line. */
  degraded: string[];
}

const EMPTY: State = {
  paused: false,
  pausedAt: null,
  skippedSlots: [],
  streaks: {},
  rejected: [],
  since: {},
  degraded: [],
};

const slotTime = new Intl.DateTimeFormat('en-US', {
  timeZone: HOST_TZ,
  hourCycle: 'h23',
  weekday: 'short',
  hour: '2-digit',
});
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The newest weekly test slot at or before `at`. `HOST_TZ` is whole hours off UTC. */
function lastTestSlot(at: number): number {
  const day = weekdays[TEST_PUSH_SLOT.weekday]!;
  const hour = TEST_PUSH_SLOT.time.slice(0, 2);
  for (let t = Math.floor(at / HOUR) * HOUR; ; t -= HOUR) {
    const part = Object.fromEntries(slotTime.formatToParts(t).map((p) => [p.type, p.value]));
    if (part['weekday'] === day && part['hour'] === hour) return t;
  }
}

export function createHeartbeat(
  deps: ServiceDeps & {
    escalations: EscalationService;
    fleet: FleetService;
    devices: DeviceService;
    secrets: SecretStore;
    /** The monitor is composed after the heartbeat: only call this from a check. */
    monitorStatus: () => MonitorStatus;
  },
  probes: HostProbes = hostProbes(deps.config)
): HeartbeatService & { check(): Promise<void>; settled(): Promise<void> } {
  const { clock, config, audit, escalations, fleet, devices, secrets, monitorStatus } = deps;
  const db = openFactoryDb(
    config.stateDir,
    'CREATE TABLE IF NOT EXISTS heartbeat (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);'
  );
  const read = db.prepare('SELECT data FROM heartbeat WHERE id = 1');
  const write = db.prepare('INSERT OR REPLACE INTO heartbeat (id, data) VALUES (1, ?)');
  const row = read.get();
  const state: State = {
    ...structuredClone(EMPTY),
    ...(row ? JSON.parse(String(row['data'])) : {}),
  };
  const save = () => void write.run(JSON.stringify(state));

  const changes = createEmitter<void>();
  let deadMan: Heartbeat['deadMan'] = 'unset';
  let lastDeadManAt: number | null = null;
  let disposed = false;

  const tailnet = (): MonitorStatus['host']['tailnet'] => {
    const status = probes.tailnetStatus();
    const up =
      status !== null &&
      clock.now() - status.at <= TAILNET_STALE_MS &&
      status.backendState === 'Running' &&
      status.tagged &&
      !status.keyExpired &&
      status.serveMappingPresent;
    return up ? 'ok' : 'down';
  };

  const host = (): MonitorStatus['host'] => {
    const lockAt = probes.versionsLockAt();
    return {
      version: config.appVersion ?? '0.0.0',
      apiVersion: FACTORY_API_VERSION,
      schemaVersion: config.schemaVersion ?? 1,
      paused: state.paused,
      rebootRequiredSince: probes.rebootRequiredSince(),
      diskFreeBytes: probes.diskFreeBytes(config.stateDir),
      versionsLockAgeDays:
        lockAt === null ? 0 : Math.max(0, Math.floor((clock.now() - lockAt) / DAY)),
      tailnet: tailnet(),
      devServerActive: probes.devServerActive(),
    };
  };

  /** When `key` was first seen holding, or null (and forgotten) once it does not. */
  const heldSince = (key: string, holds: boolean): number | null => {
    if (!holds) {
      delete state.since[key];
      return null;
    }
    return (state.since[key] ??= clock.now());
  };
  const heldFor = (key: string, holds: boolean, ms: number) => {
    const since = heldSince(key, holds);
    return since !== null && clock.now() - since > ms;
  };

  const pauseCovers = (slot: number) => state.pausedAt !== null && state.pausedAt <= slot + HOUR;

  const pushBroken = (): boolean => {
    const now = clock.now();
    const phones = devices
      .list()
      .filter(
        (d): d is Device & { activatedAt: number } =>
          d.role === 'phone' && d.activatedAt !== null && d.revokedAt === null
      );
    const subscribed = phones.filter((d) => d.pushSubscription !== null);
    const unsubscribed = heldFor(
      'no_subscription',
      phones.length > 0 && subscribed.length === 0,
      DAY
    );

    const slot = lastTestSlot(now - DAY);
    // A Pause over the slot means no test push was sent.
    const skipped = state.skippedSlots.includes(slot) || (state.paused && pauseCovers(slot));
    const expected = subscribed.filter((d) => d.activatedAt < slot);
    const unacked =
      !skipped && expected.length > 0 && expected.every((d) => (d.lastTestPushAckAt ?? 0) < slot);
    return unsubscribed || unacked;
  };

  /** Everything failing right now. */
  const findings = (status: MonitorStatus): Set<string> => {
    const now = clock.now();
    const found = new Set<string>();
    const add = (check: Check, detail?: string) => found.add(detail ? `${check}:${detail}` : check);
    const rejected = new Set<SecretName>(state.rejected);

    for (const name of sources) {
      const source = status[name];
      if (source.error === 'auth_expired') rejected.add(sourceSecrets[name]);
      const active = source.enabled && !source.paused && !state.paused;
      const since = heldSince(`source:${name}`, active);
      if (since === null) continue;
      const lastOk = Math.max(source.lastOkAt ?? 0, since);
      if (now - lastOk > SOURCE_SILENT_MS) add('source_silent');
      else if (source.error !== null && source.error !== 'auth_expired') add('source_error_recent');
      if (now - Math.max(source.lastPollAt ?? 0, since) > 3 * source.effectiveIntervalMs) {
        add('source_behind');
      }
    }

    const { error } = status.triage;
    if (error === 'auth_expired') rejected.add('claude-triage-token');
    else if (error !== null) add('triage_failing');
    if (heldFor(TRIAGE_DOWN, error === 'unavailable' || error === 'invalid_output', DAY)) {
      found.add(TRIAGE_DOWN);
    }
    for (const secret of rejected) add('credential_rejected', secret);
    if (status.push.consecutiveFailures > 0) add('push_send_failing');

    if (
      probes.diskFreeBytes('/') < MIN_ROOT_FREE ||
      probes.diskFreeBytes(config.stateDir) < MIN_STATE_FREE
    ) {
      add('disk_low');
    }
    if (tailnet() === 'down') add('tailnet_down');
    if (pushBroken()) add('push_broken');

    const rebootSince = probes.rebootRequiredSince();
    if (rebootSince !== null) add('reboot_required');
    const lockAt = probes.versionsLockAt();
    if (lockAt !== null && now - lockAt > VERSIONS_LOCK_OLD_MS) add('versions_lock_old');
    if (!probes.devServerActive()) add('dev_server_inactive');
    return found;
  };

  const classOf = (key: string) => HOST_CHECKS[key.split(':')[0] as Check];

  const updateStreaks = (found: Set<string>) => {
    const keys = new Set([...Object.keys(state.streaks), ...found]);
    for (const key of keys) {
      if (classOf(key) !== 'liveness') continue;
      const streak = (state.streaks[key] ??= { fails: 0, passes: 0, alarmed: false });
      const failing = found.has(key);
      streak.fails = failing ? streak.fails + 1 : 0;
      streak.passes = failing ? 0 : streak.passes + 1;
      if (streak.fails >= PERIODS_TO_CHANGE) streak.alarmed = true;
      if (streak.passes >= PERIODS_TO_CHANGE) streak.alarmed = false;
      if (!failing && !streak.alarmed) delete state.streaks[key];
    }
  };

  /** A degraded check is one digest line when it starts, and nothing else. */
  const writeDigest = (found: Set<string>) => {
    const rebootSince = probes.rebootRequiredSince();
    const current = [...found].filter(
      (key) =>
        classOf(key) === 'degraded' &&
        (key !== 'reboot_required' || clock.now() - rebootSince! >= REBOOT_DIGEST_AFTER_MS)
    );
    for (const key of current) {
      if (state.degraded.includes(key)) continue;
      const line: Omit<DigestItem, 'id' | 'at'> = {
        source: 'factory',
        kind: 'host',
        subjectKey: key,
        count: 1,
        title: `Host degraded: ${words(key)}`,
        summary: 'A host check is degraded. Run doctor on the host for details.',
        quote: null,
        url: null,
        escalationId: null,
        eventId: null,
      };
      fleet.addDigest(line);
    }
    state.degraded = current;
  };

  /** `host` is a shared kind: other producers' keys are not ours to retract. */
  const owns = (dedupeKey: string) => {
    const [kind, check = ''] = dedupeKey.split(':');
    return kind === 'host' && (check === TRIAGE_DOWN || Object.hasOwn(HOST_CHECKS, check));
  };

  /** One in-app `host` escalation per alarmed key, retracted when it recovers. Never pushed. */
  const reconcile = async (alarmed: string[]) => {
    const live = escalations
      .list()
      .filter((e) => e.kind === 'host' && (e.state === 'open' || e.state === 'answered'));
    for (const e of live) {
      if (owns(e.dedupeKey) && !alarmed.some((key) => e.dedupeKey === `host:${key}`)) {
        escalations.retract(null, e.id, 'resolved');
      }
    }
    for (const key of alarmed) {
      const dedupeKey = `host:${key}`;
      if (live.some((e) => e.dedupeKey === dedupeKey)) continue;
      await escalations.publish(
        { role: 'host', deviceId: null },
        {
          kind: 'host',
          title: `Host: ${words(key)}`.slice(0, 80),
          body: `The host check \`${key}\` is failing. Run \`doctor\` on the host.`,
          untrustedText: null,
          subject: {
            projectId: null,
            taskId: null,
            jobId: null,
            conversationId: null,
            url: null,
          },
          bound: { type: 'subject', key: dedupeKey },
          recommended: null,
          dedupeKey,
        }
      );
    }
  };

  const deadManUrl = async () => {
    if (config.deadManUrl) return config.deadManUrl;
    const secret = await secrets.get('dead-man-url');
    return secret.success ? secret.data.trim() : undefined;
  };

  const ping = async (alarmed: string[] | null) => {
    const url = await deadManUrl();
    if (!url) {
      deadMan = 'unset';
      return;
    }
    deadMan = alarmed?.length === 0 ? 'ok' : 'fail';
    if (alarmed === null) return; // unhealthy: silence is the alarm
    const target = alarmed.length
      ? `${url.replace(/\/+$/, '')}/fail?reason=${encodeURIComponent(alarmed.join(','))}`
      : url;
    try {
      await probes.request(target);
      lastDeadManAt = clock.now();
    } catch {
      // The dead-man service notices the missing ping. Never log the URL: it is a secret.
    }
  };

  const runCheck = async () => {
    if (disposed) return;
    let alarmed: string[] | null = null;
    try {
      const found = findings(monitorStatus());
      updateStreaks(found);
      writeDigest(found);
      save();
      alarmed = Object.keys(state.streaks).filter((key) => state.streaks[key]!.alarmed);
      await reconcile(found.has(TRIAGE_DOWN) ? [...alarmed, TRIAGE_DOWN] : alarmed);
    } catch (error) {
      process.stderr.write(`factory host checks failed: ${String(error)}\n`);
      alarmed = null;
    }
    await ping(alarmed);
    if (!disposed) changes.emit();
  };

  // One check at a time: two overlapping ones would both publish.
  let running = Promise.resolve();
  const check = () => (running = running.then(runCheck));

  let timer: TimerHandle | undefined;
  const schedule = (delay: number) => {
    timer = clock.schedule(
      delay,
      () => {
        schedule(DEAD_MAN_PERIOD_MS);
        void check();
      },
      { unref: true }
    );
  };
  schedule(FIRST_CHECK_MS);

  const setPaused = (paused: boolean, deviceId: string, detail: string) => {
    // Only real transitions: a second Pause from another device must not move the start.
    if (paused !== state.paused) {
      const now = clock.now();
      if (paused) state.pausedAt = now;
      else {
        // Checks only ever ask about slots from the newest one at least a day old onwards.
        const oldest = lastTestSlot(now - DAY);
        const covered = [oldest, lastTestSlot(now)].filter((s) => s < now && pauseCovers(s));
        const kept = state.skippedSlots.filter((s) => s >= oldest);
        state.skippedSlots = [...new Set([...kept, ...covered])];
      }
      state.paused = paused;
      save();
    }
    audit.append({
      at: clock.now(),
      type: paused ? 'pause' : 'resume',
      deviceId,
      requestId: null,
      bindingHash: null,
      detail,
    });
    changes.emit();
  };

  return {
    current: () => ({ hostTime: clock.now(), paused: state.paused, deadMan, lastDeadManAt }),
    pause: (deviceId, reason) => setPaused(true, deviceId, reason),
    resume: (deviceId) => setPaused(false, deviceId, 'resume'),
    host,
    noteCredential(secret, rejected) {
      if (disposed || state.rejected.includes(secret) === rejected) return;
      state.rejected = rejected
        ? [...state.rejected, secret]
        : state.rejected.filter((name) => name !== secret);
      save();
    },
    check,
    settled: () => running,
    onChange: (listener) => changes.subscribe(listener),
    async dispose() {
      disposed = true;
      timer?.dispose();
      await running;
      db.close();
    },
  };
}

const words = (key: string) => key.replace(/_/g, ' ').replace(':', ': ');

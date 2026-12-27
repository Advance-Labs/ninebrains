/**
 * Owner: E-02 (push delivery, quiet hours, host caps), contracts §3.1/§3.5.
 *
 * One synchronous `evaluate` decides what leaves, on every escalation or fleet change and on a
 * timer (presence, quiet hours, the coalescing window and the test slot are all functions of time).
 * What was pushed or moved to the digest lives in `factory.db`, so a restart does not push twice.
 */
import type { TimerHandle } from '@emdash/shared/scheduling';
import { randomToken } from '../../api/canonical';
import { isAllowedPushEndpoint, type Device, type PushPayload } from '../../api/devices';
import { ESCALATION_KINDS, mayPush, type Escalation } from '../../api/escalations';
import { FLEET_STALE_AFTER_MS } from '../../api/fleet';
import { CLOSED_RETENTION_MS } from '../../api/lifecycle';
import {
  COALESCE_WINDOW_MINUTES,
  HOST_TZ,
  hostCapsSchema,
  MAX_PUSHES_PER_HOUR,
  MAX_PUSHES_PER_SUBJECT_PER_HOUR,
  TEST_PUSH_SLOT,
  type HostCaps,
} from '../../api/monitor';
import type { PushSender } from '../../api/ports';
import type {
  DeliveryService,
  DeviceService,
  EscalationService,
  FleetService,
  ServiceDeps,
} from '../../api/services';
import { openFactoryDb } from '../db';

export const PRESENCE_WINDOW_MS = 15 * 60_000;
export const DELIVERY_TICK_MS = 30_000;
const RETRY_MS = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS host_caps (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pushes (
    at INTEGER NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL,
    opens_window INTEGER NOT NULL, ok INTEGER
  );
  CREATE TABLE IF NOT EXISTS pushed (
    request_id TEXT PRIMARY KEY, subject TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS moved (request_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
`;

const hostTime = new Intl.DateTimeFormat('en-US', {
  timeZone: HOST_TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function local(at: number) {
  const part = Object.fromEntries(hostTime.formatToParts(at).map((p) => [p.type, p.value]));
  const day = `${part['year']}-${part['month']}-${part['day']}`;
  return {
    day,
    weekday: new Date(`${day}T00:00:00Z`).getUTCDay(),
    minute: Number(part['hour']) * 60 + Number(part['minute']),
  };
}

function minuteOfDay(time: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error(`quiet hours must be HH:MM, got "${time}"`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function isQuiet(quiet: HostCaps['quietHours'], minute: number): boolean {
  if (!quiet) return false;
  const start = minuteOfDay(quiet.start);
  const end = minuteOfDay(quiet.end);
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** A once-a-day slot stays open for an hour, so a failed send or a restart still makes it. */
const inSlot = (minute: number, time: string) =>
  minute >= minuteOfDay(time) && minute < minuteOfDay(time) + 60;

const subjectKeyOf = (e: Escalation) => e.dedupeKey.slice(e.kind.length + 1);

export function createDelivery(
  deps: ServiceDeps & {
    escalations: EscalationService;
    fleet: FleetService;
    devices: DeviceService;
    push: PushSender;
  }
): DeliveryService {
  const { clock, config, audit, escalations, fleet, devices, push } = deps;
  const db = openFactoryDb(config.stateDir, SCHEMA);

  const storedCaps = db.prepare('SELECT data FROM host_caps WHERE id = 1').get();
  let caps = hostCapsSchema.parse(storedCaps ? JSON.parse(String(storedCaps['data'])) : {});

  const insertPush = db.prepare(
    'INSERT INTO pushes (at, day, kind, opens_window) VALUES (?, ?, ?, ?)'
  );
  const finishPush = db.prepare('UPDATE pushes SET ok = ? WHERE rowid = ?');
  // `ok IS NOT 0`: a push still in flight counts, a failed one does not.
  const onDay = db.prepare(
    "SELECT count(*) AS n FROM pushes WHERE kind != 'test' AND ok IS NOT 0 AND day = ?"
  );
  const since = db.prepare(
    "SELECT count(*) AS n FROM pushes WHERE kind != 'test' AND ok IS NOT 0 AND at > ?"
  );
  const slotTaken = db.prepare(
    'SELECT 1 FROM pushes WHERE kind = ? AND day = ? AND ok IS NOT 0 LIMIT 1'
  );
  const lastWindow = db.prepare(
    'SELECT max(at) AS at FROM pushes WHERE opens_window = 1 AND ok IS NOT 0'
  );
  const wasPushed = db.prepare('SELECT 1 FROM pushed WHERE request_id = ?');
  const wasMoved = db.prepare('SELECT 1 FROM moved WHERE request_id = ?');
  const subjectPushes = db.prepare(
    'SELECT count(DISTINCT at) AS n FROM pushed WHERE subject = ? AND at > ?'
  );
  const markPushed = db.prepare(
    'INSERT OR REPLACE INTO pushed (request_id, subject, at) VALUES (?, ?, ?)'
  );
  const unmarkPushed = db.prepare('DELETE FROM pushed WHERE request_id = ?');
  const markMoved = db.prepare('INSERT INTO moved (request_id, at) VALUES (?, ?)');
  const prunes = ['pushes', 'pushed', 'moved'].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE at < ?`)
  );

  const count = (row: unknown) => Number((row as { n: number }).n);
  const subjectOf = (e: Escalation) =>
    e.subject.conversationId ?? e.subject.jobId ?? e.subject.taskId ?? subjectKeyOf(e);

  const phones = () =>
    devices
      .list()
      .filter(
        (d): d is Device & { pushSubscription: NonNullable<Device['pushSubscription']> } =>
          d.role === 'phone' &&
          d.activatedAt !== null &&
          d.revokedAt === null &&
          d.pushSubscription !== null &&
          isAllowedPushEndpoint(d.pushSubscription.endpoint)
      );

  let disposed = false;
  let evaluating = false;
  let holding = false;
  let retryAt = 0;
  const inFlight = new Set<Promise<void>>();

  /** `later`, or over a cap: one digest line, and this request never pushes again. */
  const moveToDigest = (e: Escalation, summary: string) => {
    markMoved.run(e.id, clock.now());
    fleet.addDigest({
      source: 'factory',
      kind: 'later',
      subjectKey: subjectKeyOf(e),
      count: 1,
      title: e.title,
      summary,
      quote: null,
      url: e.subject.url,
      escalationId: e.id,
      eventId: null,
    });
  };

  const send = (
    targets: ReturnType<typeof phones>,
    payload: PushPayload,
    ttlSec: number,
    { opensWindow = false, onFailure = () => {} } = {}
  ) => {
    const now = clock.now();
    const row = insertPush.run(now, local(now).day, payload.kind, opensWindow ? 1 : 0);
    const sending = Promise.all(
      targets.map(async (device) => {
        if (payload.kind === 'test') devices.noteTestPush?.(device.id, payload.ref!);
        try {
          const result = await push.send(device.pushSubscription, payload, {
            urgency: 'normal',
            ttlSec,
          });
          // Dropped, it leaves `activeSubscriptions`; the push itself still counts as failed.
          if (!result.success && result.error === 'gone') {
            devices.dropPushSubscription?.(device.id, device.pushSubscription.endpoint);
          }
          return result.success;
        } catch {
          return false;
        }
      })
    ).then((results) => {
      inFlight.delete(sending);
      const ok = results.some(Boolean);
      finishPush.run(ok ? 1 : 0, row.lastInsertRowid);
      if (ok) return;
      retryAt = clock.now() + RETRY_MS;
      onFailure();
    });
    inFlight.add(sending);
  };

  const overCap = (now: number) =>
    count(onDay.get(local(now).day)) >= caps.maxPushesPerDay ||
    count(since.get(now - HOUR)) >= MAX_PUSHES_PER_HOUR;

  const pushSlots = (now: number, targets: ReturnType<typeof phones>) => {
    const { day, weekday, minute } = local(now);
    const free = (kind: 'test' | 'digest') => !slotTaken.get(kind, day);
    if (weekday === TEST_PUSH_SLOT.weekday && inSlot(minute, TEST_PUSH_SLOT.time) && free('test')) {
      send(targets, { v: 1, kind: 'test', count: 0, ref: randomToken(16) }, DAY / 1000);
    }
    const end = caps.quietHours?.end;
    if (!caps.digestPushAtQuietEnd || !end || !inSlot(minute, end) || !free('digest')) return;
    const items =
      escalations.list().filter((e) => e.kind === 'draft' && e.state === 'open').length +
      fleet.digest(now - DAY).filter((item) => item.kind === 'proposal').length;
    if (items === 0 || overCap(now)) return;
    send(targets, { v: 1, kind: 'digest', count: items, ref: null }, (12 * HOUR) / 1000);
  };

  const decide = () => {
    const now = clock.now();
    const waiting: Escalation[] = [];
    for (const e of escalations.list()) {
      if (e.state !== 'open' || !ESCALATION_KINDS[e.kind].pushes) continue;
      if (wasMoved.get(e.id)) continue;
      // The table says `normal` for every pushable kind, so `digest` here means `later`.
      if (!mayPush(e)) moveToDigest(e, 'Moved to the digest with Later.');
      else if (!wasPushed.get(e.id)) waiting.push(e);
    }

    if (isQuiet(caps.quietHours, local(now).minute) || now < retryAt) return;
    const targets = phones();
    if (targets.length === 0) return;
    pushSlots(now, targets);

    const seenAt = fleet.desktopPublishedAt();
    const activeAt = fleet.desktopActiveAt();
    const atTheMac =
      seenAt !== null &&
      activeAt !== null &&
      now - seenAt < FLEET_STALE_AFTER_MS &&
      now - activeAt < PRESENCE_WINDOW_MS;
    const ready = waiting.filter(
      (e) => !(atTheMac && ESCALATION_KINDS[e.kind].producer === 'desktop')
    );

    const windowStart = lastWindow.get()?.['at'];
    if (windowStart != null && now < Number(windowStart) + COALESCE_WINDOW_MINUTES * 60_000) {
      if (ready.length > 0) holding = true;
      return;
    }
    const followUp = holding;
    holding = false;
    if (ready.length === 0) return;

    const capped = overCap(now);
    const items: Escalation[] = [];
    for (const e of ready) {
      const subjectCapped =
        count(subjectPushes.get(subjectOf(e), now - HOUR)) >= MAX_PUSHES_PER_SUBJECT_PER_HOUR;
      if (capped || subjectCapped) moveToDigest(e, 'Not pushed: the push cap was reached.');
      else items.push(e);
    }
    if (items.length === 0) return;

    for (const e of items) markPushed.run(e.id, subjectOf(e), now);
    const ttlMs = Math.min(...items.map((e) => e.expiresAt)) - now;
    send(
      targets,
      {
        v: 1,
        kind: 'needs_you',
        count: items.length,
        ref: items.length === 1 ? items[0]!.id : null,
      },
      Math.max(60, Math.ceil(ttlMs / 1000)),
      {
        opensWindow: !followUp,
        onFailure: () => items.forEach((e) => unmarkPushed.run(e.id)),
      }
    );
  };

  /** Never throws into the caller (a publish or an answer), and never re-enters itself. */
  const evaluate = () => {
    if (disposed || evaluating) return;
    evaluating = true;
    try {
      decide();
    } catch (error) {
      console.error('factory delivery failed', error);
    } finally {
      evaluating = false;
    }
  };

  const unsubscribe = [escalations.onChange(evaluate), fleet.onChange(evaluate)];
  let timer: TimerHandle;
  const schedule = () => {
    timer = clock.schedule(
      DELIVERY_TICK_MS,
      () => {
        for (const prune of prunes) prune.run(clock.now() - CLOSED_RETENTION_MS);
        evaluate();
        schedule();
      },
      { unref: true }
    );
  };
  schedule();

  return {
    hostCaps: () => caps,
    setHostCaps(next) {
      const parsed = hostCapsSchema.parse(next);
      if (parsed.quietHours) {
        minuteOfDay(parsed.quietHours.start);
        minuteOfDay(parsed.quietHours.end);
      }
      db.prepare('INSERT OR REPLACE INTO host_caps (id, data) VALUES (1, ?)').run(
        JSON.stringify(parsed)
      );
      caps = parsed;
      audit.append({
        at: clock.now(),
        type: 'configure',
        deviceId: null,
        requestId: null,
        bindingHash: null,
        detail: 'host caps',
      });
      evaluate();
    },
    stats() {
      const now = clock.now();
      const last = db
        .prepare("SELECT max(at) AS at FROM pushes WHERE kind != 'test' AND ok = 1")
        .get()?.['at'];
      // Test pushes count here: in a quiet week they are the only sign that sending is broken.
      const failures = db.prepare(
        `SELECT count(*) AS n FROM pushes WHERE ok = 0 AND rowid >
           coalesce((SELECT max(rowid) FROM pushes WHERE ok = 1), 0)`
      );
      return {
        activeSubscriptions: phones().length,
        lastPushOkAt: last == null ? null : Number(last),
        consecutiveFailures: count(failures.get()),
        pushesToday: count(onDay.get(local(now).day)),
        pushesThisWeek: count(since.get(now - 7 * DAY)),
      };
    },
    // Returns a promise: `runtime.dispose` waits for sends in flight before the stores close.
    async dispose() {
      disposed = true;
      timer.dispose();
      unsubscribe.forEach((off) => off());
      await Promise.all(inFlight);
      db.close();
    },
  };
}

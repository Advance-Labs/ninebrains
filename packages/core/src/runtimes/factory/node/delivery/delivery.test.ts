import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err } from '@emdash/shared';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createDelivery } from '.';
import {
  createFakePushSender,
  createInMemoryFactoryRuntime,
  sha256Hex,
  type EscalationInput,
  type FactoryRuntime,
  type FleetPublish,
  type HostCaps,
  type ProducerRole,
} from '../../api';
import { permissionInput } from '../../testing/rules';

const MINUTE = 60_000;
/** Wall time in America/Toronto (EST, UTC-5) on a December 2026 day; the 22nd is a Tuesday. */
const et = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour + 5, minute);
const NOON = et(23, 12);

const dirs: string[] = [];
const runtimes: FactoryRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

interface Options {
  start?: number;
  stateDir?: string;
  push?: ReturnType<typeof createFakePushSender>;
  subscribe?: boolean;
}

async function host({ start = NOON, stateDir, push, subscribe = true }: Options = {}) {
  if (!stateDir) dirs.push((stateDir = mkdtempSync(join(tmpdir(), 'factory-delivery-'))));
  const clock = new ManualClock(start);
  const sender = push ?? createFakePushSender();
  let delivery!: ReturnType<typeof createDelivery>;
  const runtime = createInMemoryFactoryRuntime({
    clock,
    config: { stateDir },
    parts: { push: () => sender, delivery: (deps) => (delivery = createDelivery(deps)) },
  });
  runtimes.push(runtime);
  const desktop = runtime.devices.authorizeDesktop('public-key', 'Mac');
  runtime.devices.createPairing(await sha256Hex('code'));
  const registered = await runtime.devices.register({
    codeHash: await sha256Hex('code'),
    attestation: { attestationObject: 'credential', clientDataJSON: 'c' },
    mac: 'mac',
    label: 'iPhone',
  });
  if (!registered.success) throw new Error(registered.error.type);
  const phone = registered.data.deviceId;
  runtime.devices.activate(phone);
  if (subscribe) {
    runtime.devices.setPushSubscription(phone, {
      endpoint: 'https://web.push.apple.com/x',
      p256dh: 'p',
      auth: 'a',
    });
  }

  const publish = async (
    input: EscalationInput = permissionInput(),
    role: ProducerRole = 'desktop'
  ) => {
    const result = await runtime.escalations.publish(
      { role, deviceId: role === 'desktop' ? desktop.id : null },
      input
    );
    if (!result.success) throw new Error(result.error.type);
    await flush();
    return result.data.id;
  };
  const advance = async (ms: number) => {
    await clock.advanceBy(ms);
    await flush();
  };
  const fleet = (idleMs: number, rows: FleetPublish['rows'] = []) =>
    runtime.fleet.publish(desktop.id, {
      rows,
      idleMs,
      pause: { paused: false, reason: null, at: null, source: null },
    });
  /** Lucas at the Mac: the desktop keeps publishing with fresh input. */
  const atDesk = async (ms: number) => {
    for (let t = 0; t < ms; t += 10_000) {
      fleet(1_000);
      await advance(10_000);
    }
  };
  const sent = (kind = 'needs_you') => sender.sent.filter((s) => s.payload.kind === kind);
  const setCaps = (caps: Partial<HostCaps>) =>
    delivery.setHostCaps({ ...delivery.hostCaps(), ...caps });
  const movedLines = () => runtime.fleet.digest(0).filter((line) => line.kind === 'later');
  return {
    stateDir,
    clock,
    runtime,
    phone,
    publish,
    advance,
    fleet,
    atDesk,
    sent,
    sender,
    setCaps,
    movedLines,
    delivery: () => delivery,
  };
}

/** A question on its own session, so no two share a subject. */
function question(n: number): EscalationInput {
  const base = permissionInput(`q${n}`);
  return {
    ...base,
    kind: 'question',
    subject: { ...base.subject, taskId: `task-${n}`, conversationId: `c${n}` },
    bound: { type: 'subject', key: `session:c${n}` },
    dedupeKey: `question:session:c${n}`,
  };
}

const hostAlarm = (): EscalationInput => ({
  ...permissionInput(),
  kind: 'host',
  bound: { type: 'subject', key: 'host:disk' },
  dedupeKey: 'host:host:disk',
});
const draft = (): EscalationInput => ({
  ...permissionInput(),
  kind: 'draft',
  bound: {
    type: 'draft',
    eventId: 'e1',
    target: { source: 'github', container: 'o/r', thread: '1' },
    text: 'hi',
  },
  dedupeKey: 'draft:thread:github:o/r:1',
});

describe('push delivery', () => {
  it('pushes only the kinds the table says push, with a payload naming nothing', async () => {
    const h = await host();
    await h.publish(draft(), 'monitor');
    await h.publish(hostAlarm(), 'host');
    await h.advance(20 * MINUTE);
    expect(h.sender.sent).toEqual([]);

    const id = await h.publish();
    expect(h.sender.sent.map((s) => s.payload)).toEqual([
      { v: 1, kind: 'needs_you', count: 1, ref: id },
    ]);
  });

  it('holds a desktop request while the desktop is active and pushes it once idle', async () => {
    const h = await host();
    h.fleet(1_000);
    await h.publish(question(1));
    for (let i = 0; i < 14 * 6; i++) {
      h.fleet(i * 10_000 + 1_000);
      await h.advance(10_000);
    }
    expect(h.sent()).toEqual([]);
    for (let i = 14 * 6; i < 16 * 6; i++) {
      h.fleet(i * 10_000 + 1_000);
      await h.advance(10_000);
    }
    expect(h.sent()).toHaveLength(1);
  });

  it('pushes a held request when the desktop stops publishing', async () => {
    const h = await host();
    h.fleet(1_000);
    await h.publish(question(1));
    expect(h.sent()).toEqual([]);
    await h.advance(2 * MINUTE);
    expect(h.sent()).toHaveLength(1);
  });

  it.each([et(23, 21, 45), et(23, 21, 50), et(23, 22, 29), et(24, 3), et(24, 7, 59)])(
    'sends nothing in quiet hours (%i)',
    async (start) => {
      const h = await host({ start });
      await h.publish(question(1));
      await h.advance(30_000);
      expect(h.sender.sent).toEqual([]);
    }
  );

  it('pushes a request still open when quiet hours end', async () => {
    const h = await host({ start: et(24, 7) });
    await h.publish(question(1));
    await h.advance(61 * MINUTE);
    expect(h.sent()).toHaveLength(1);
  });

  it('pushes the first item at once and folds five more into one follow-up', async () => {
    const h = await host();
    await h.publish(question(0));
    expect(h.sent()).toHaveLength(1);
    for (let n = 1; n <= 5; n++) {
      await h.advance(MINUTE);
      await h.publish(question(n));
    }
    expect(h.sent()).toHaveLength(1);
    await h.advance(5 * MINUTE);
    expect(h.sent().map((s) => s.payload.count)).toEqual([1, 5]);
    await h.advance(30 * MINUTE);
    expect(h.sent()).toHaveLength(2);
  });

  it('keeps three pushes an hour and sends the rest to the digest', async () => {
    const h = await host();
    for (let n = 1; n <= 5; n++) {
      await h.publish(question(n));
      await h.advance(11 * MINUTE);
    }
    expect(h.sent()).toHaveLength(3);
    expect(h.movedLines().map((l) => l.subjectKey)).toEqual(['session:c4', 'session:c5']);
  });

  it('keeps maxPushesPerDay', async () => {
    const h = await host({ start: et(23, 9) });
    h.setCaps({ maxPushesPerDay: 2 });
    for (let n = 1; n <= 3; n++) {
      await h.publish(question(n));
      await h.advance(61 * MINUTE);
    }
    expect(h.sent()).toHaveLength(2);
    expect(h.movedLines()).toHaveLength(1);
  });

  it('keeps one push per subject an hour', async () => {
    const h = await host();
    await h.publish(permissionInput('t1'));
    await h.advance(11 * MINUTE);
    await h.publish(permissionInput('t2'));
    expect(h.sent()).toHaveLength(1);
    expect(h.movedLines()).toHaveLength(1);
  });

  it('moves `later` to the digest once, even after a push', async () => {
    const h = await host();
    const id = await h.publish(question(1));
    const opened = h.runtime.escalations.open(h.phone, id);
    if (!opened.success) throw new Error(opened.error.type);
    const answered = await h.runtime.escalations.answer(
      { role: 'phone', deviceId: h.phone },
      {
        binding: {
          requestId: id,
          choiceId: 'later',
          bindingHash: opened.data.escalation.bindingHash,
          revision: 0,
          deviceId: h.phone,
          expiresAt: opened.data.nonce.expiresAt,
          nonce: opened.data.nonce.nonce,
        },
        proof: { authenticatorData: 'a', clientDataJSON: 'c', signature: 's' },
      },
      async () => true
    );
    expect(answered.success).toBe(true);
    await h.advance(30 * MINUTE);
    expect(h.sent()).toHaveLength(1);
    expect(h.movedLines().map((l) => l.escalationId)).toEqual([id]);
  });

  it('sends the opt-in digest push when quiet hours end, only for a draft or proposal', async () => {
    const off = await host({ start: et(24, 7) });
    await off.publish(draft(), 'monitor');
    await off.advance(2 * 60 * MINUTE);
    expect(off.sender.sent).toEqual([]);

    const empty = await host({ start: et(24, 7) });
    empty.setCaps({ digestPushAtQuietEnd: true });
    await empty.advance(2 * 60 * MINUTE);
    expect(empty.sender.sent).toEqual([]);

    const on = await host({ start: et(24, 7) });
    on.setCaps({ digestPushAtQuietEnd: true });
    await on.publish(draft(), 'monitor');
    await on.advance(2 * 60 * MINUTE);
    expect(on.sent('digest').map((s) => s.payload)).toEqual([
      { v: 1, kind: 'digest', count: 1, ref: null },
    ]);
  });

  it('sends the weekly test push at its slot, outside every cap and the stats', async () => {
    const h = await host({ start: et(22, 10, 59) });
    h.setCaps({ maxPushesPerDay: 0 });
    await h.advance(30_000);
    expect(h.sender.sent).toEqual([]);
    await h.advance(2 * 60 * MINUTE);
    expect(h.sent('test').map((s) => s.payload.count)).toEqual([0]);
    expect(h.sent('test')[0]!.payload.ref).toEqual(expect.any(String));
    expect(h.delivery().stats()).toEqual({
      activeSubscriptions: 1,
      lastPushOkAt: null,
      consecutiveFailures: 0,
      pushesToday: 0,
      pushesThisWeek: 0,
    });
  });

  it('keeps the request pending and retries when every send fails', async () => {
    const sender = createFakePushSender();
    const send = sender.send;
    sender.send = async () => err('network');
    const h = await host({ push: sender });
    await h.publish(question(1));
    expect(h.delivery().stats()).toMatchObject({ consecutiveFailures: 1, pushesToday: 0 });
    sender.send = send;
    await h.advance(2 * MINUTE);
    expect(h.sent()).toHaveLength(1);
    expect(h.delivery().stats()).toMatchObject({ consecutiveFailures: 0, pushesToday: 1 });
  });

  it('holds everything until a phone subscribes', async () => {
    const h = await host({ subscribe: false });
    await h.publish(question(1));
    expect(h.sender.sent).toEqual([]);
    expect(h.movedLines()).toEqual([]);
  });

  it('keeps host caps and what it already pushed across a restart', async () => {
    const first = await host();
    first.setCaps({ maxPushesPerDay: 1 });
    await first.publish(permissionInput('t1'));
    await runtimes.pop()!.dispose();

    const second = await host({ stateDir: first.stateDir });
    expect(second.delivery().hostCaps().maxPushesPerDay).toBe(1);
    await second.publish(question(2));
    expect(second.sender.sent).toEqual([]);
  });

  it('refuses quiet hours it cannot read', async () => {
    const h = await host();
    expect(() => h.setCaps({ quietHours: { start: '9pm', end: '08:00' } })).toThrow();
  });

  it('F19: a scripted day sends at most two pushes and none in quiet hours', async () => {
    const h = await host({ start: et(23, 14) });
    h.fleet(1_000);
    await h.publish(permissionInput('active')); // attended prompt while at the Mac
    await h.atDesk(11 * MINUTE); // it expires unanswered
    await h.publish(draft(), 'monitor');
    await h.publish(hostAlarm(), 'host');
    await h.advance(60 * MINUTE);
    await h.publish(question(1)); // away: t=0
    await h.publish(question(2)); // folds
    await h.publish(question(3)); // folds
    await h.advance(et(23, 21, 55) - h.clock.now());
    await h.publish(permissionInput('quiet'));
    await h.advance(12 * 60 * MINUTE);
    expect(h.sent().map((s) => s.payload.count)).toEqual([1, 2]);
    expect(h.sender.sent).toHaveLength(2);
  });
});

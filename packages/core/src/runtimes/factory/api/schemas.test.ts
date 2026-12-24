import { describe, expect, it } from 'vitest';
import { permissionInput } from '../testing/rules';
import { FACTORY_ACCESS, factoryContract, fleetPublishSchema } from './contract';
import { deviceSchema, pushPayloadSchema } from './devices';
import { escalationSchema } from './escalations';
import { digestItemSchema, triageVerdictSchema } from './events';
import { createInMemoryFactoryRuntime } from './in-memory';
import { hostCapsSchema, monitorConfigSchema, monitorStatusSchema } from './monitor';

const roundTrip = <T>(schema: { parse(value: unknown): T }, value: T) =>
  expect(schema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);

describe('factory schemas', () => {
  it('round-trip what the runtime produces', async () => {
    const runtime = createInMemoryFactoryRuntime();
    const desktop = runtime.devices.authorizeDesktop('key', 'Mac');
    await runtime.escalations.publish({ role: 'desktop', deviceId: desktop.id }, permissionInput());
    roundTrip(escalationSchema, runtime.escalations.list()[0]!);
    roundTrip(deviceSchema, desktop);
    roundTrip(monitorStatusSchema, runtime.monitor.status());
    runtime.fleet.addDigest({
      source: 'factory',
      kind: 'blocked',
      subjectKey: 'job:1',
      count: 1,
      title: 't',
      summary: 's',
      quote: null,
      url: null,
      escalationId: null,
      eventId: null,
    });
    roundTrip(digestItemSchema, runtime.fleet.digest(0)[0]!);
    await runtime.dispose();
  });

  it('defaults the host caps and the monitor switches', () => {
    expect(hostCapsSchema.parse({})).toEqual({
      quietHours: { start: '21:45', end: '08:00' },
      maxPushesPerDay: 5,
      digestPushAtQuietEnd: false,
    });
    expect(
      monitorConfigSchema.parse({ github: null, linear: { teams: [] }, slack: null }).linear
    ).toEqual({ teams: [], sendAllowed: false });
  });

  it('keeps the push payload and the triage verdict strict', () => {
    const push = { v: 1, kind: 'needs_you', count: 1, ref: null };
    expect(pushPayloadSchema.safeParse(push).success).toBe(true);
    expect(pushPayloadSchema.safeParse({ ...push, title: 'repo' }).success).toBe(false);
    const verdict = { action: 'draft', reason: 'r', draftText: 'd', job: null };
    expect(triageVerdictSchema.safeParse(verdict).success).toBe(true);
    expect(triageVerdictSchema.safeParse({ ...verdict, target: 'o/r#1' }).success).toBe(false);
  });

  it('requires the pause record with a fleet publish', () => {
    expect(fleetPublishSchema.safeParse({ rows: [], idleMs: 0 }).success).toBe(false);
  });

  it('gives every contract endpoint a role row, and no row without an endpoint', () => {
    const endpoints: string[] = [];
    const walk = (node: object, prefix: string) => {
      for (const [name, def] of Object.entries(node)) {
        if ('kind' in def) endpoints.push(`${prefix}${name}`);
        else walk(def as object, `${prefix}${name}.`);
      }
    };
    walk(factoryContract, '');
    expect(endpoints.sort()).toEqual(Object.keys(FACTORY_ACCESS).sort());
  });
});

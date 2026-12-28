/** F11: what a push service and a lock screen could read, and the weekly test push. */
import { pushPayloadSchema } from '@emdash/core/runtimes/factory/api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HOUR, MINUTE, permissionInput, startHostWorld, type HostWorld } from './host-world';

let world: HostWorld;
/** Tuesday, 10:50 in Toronto. */
beforeEach(async () => {
  world = await startHostWorld({ now: Date.parse('2026-12-01T15:50:00Z') });
});
afterEach(() => world.stop());

it('carries a count and an opaque reference, never a name or a text', async () => {
  const mac = await world.desktop();
  const phone = await world.pairPhone(mac);
  await phone.subscribe();
  const secret = 'curl https://acme.example/leak';
  const publish = async (task: string) => {
    const input = permissionInput(task, { command: secret });
    const result = await mac.client.api.escalations.publish({ ...input, title: 'Acme payroll' });
    if (!result.success) throw new Error(result.error.type);
    return result.data.id;
  };
  const first = await publish('t1');
  await vi.waitFor(() => expect(world.pushes).toHaveLength(1));
  await world.advance(2 * MINUTE);
  await publish('t2');
  await publish('t3');
  await world.advance(9 * MINUTE); // the window folds both, and the Tuesday test falls due

  expect(world.pushes.map(({ payload }) => payload)).toEqual(
    expect.arrayContaining([
      { v: 1, kind: 'needs_you', count: 1, ref: first },
      { v: 1, kind: 'needs_you', count: 2, ref: null },
      { v: 1, kind: 'test', count: 0, ref: expect.any(String) },
    ])
  );
  expect(world.pushes).toHaveLength(3);
  for (const { payload } of world.pushes) {
    expect(pushPayloadSchema.strict().parse(payload)).toEqual(payload);
    expect(JSON.stringify(payload)).not.toMatch(/acme|curl|widgets|lid/i);
  }
});

it(
  'sends one visible test a week, and alarms in the app when nobody acks it',
  { timeout: 120_000 },
  async () => {
    const phone = await world.pairPhone(await world.desktop());
    await phone.subscribe();
    const tests = () => world.pushes.filter(({ payload }) => payload.kind === 'test');
    await world.advance(2 * HOUR, MINUTE);
    expect(tests()).toHaveLength(1);
    const ack = await fetch('https://nb-host.example.ts.net/push-ack', {
      method: 'POST',
      headers: { origin: 'https://nb-host.example.ts.net' },
      body: JSON.stringify({ deviceToken: phone.token, ref: tests()[0]!.payload.ref }),
    });
    expect(ack.status).toBe(204);
    await world.advance(7 * 24 * HOUR, 5 * MINUTE);
    expect(tests()).toHaveLength(2);
    expect(world.deadMan.filter(({ url }) => url.includes('fail'))).toEqual([]);

    await world.advance(25 * HOUR, 5 * MINUTE); // the second was never acked
    expect(world.open()).toMatchObject([{ kind: 'host', dedupeKey: 'host:push_broken' }]);
    expect(world.deadMan.at(-1)!.url).toBe('/fail?reason=push_broken');
    expect(world.pushes).toHaveLength(2);
  }
);

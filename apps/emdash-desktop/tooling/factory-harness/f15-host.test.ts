/** F15: the desktop is away. Its jobs show no signal, one digest line says so, and no phone rings. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  jobRow,
  MINUTE,
  permissionInput,
  SECOND,
  startHostWorld,
  type HostWorld,
} from './host-world';

let world: HostWorld;
beforeEach(async () => {
  world = await startHostWorld();
});
afterEach(() => world.stop());

it('30 minutes without the desktop: no signal within a minute, one digest line, no push', async () => {
  const mac = await world.desktop();
  const phone = await world.pairPhone(mac);
  await phone.subscribe();
  const jobs = [jobRow('t1'), jobRow('t2', { name: 'Fix the lid' })];
  await mac.publish(jobs);
  const asked = await mac.client.api.escalations.publish(permissionInput('t2'));
  if (!asked.success) throw new Error(asked.error.type);
  await vi.waitFor(() => expect(world.pushes).toHaveLength(1));

  const rows = () => world.runtime.fleet.rows();
  expect(rows().map((row) => row.signal)).toEqual(['live', 'live']);
  mac.offline();
  const session = await phone.unlocked();
  const answer = await phone.sign(session, asked.data.id, 'allow-once');
  expect(await session.wire.escalations.answer(answer)).toMatchObject({
    success: true,
    data: { state: 'answered' },
  });
  world.pushes.length = 0;
  await world.advance(61 * SECOND, SECOND);
  expect(rows()).toMatchObject([
    { id: 't1', group: 'working', signal: 'no_signal' },
    {
      id: 't2',
      group: 'working',
      signal: 'no_signal',
      activity: 'answered, waiting for the desktop',
    },
  ]);
  await world.advance(29 * MINUTE);

  expect(rows()).toMatchObject([
    { id: 't1', signal: 'no_signal', signals: { stall: null } },
    { id: 't2', signal: 'no_signal', signals: { stall: null } },
  ]);
  const lines = world.runtime.fleet.digest(0);
  expect(lines.filter((line) => line.kind === 'desktop_offline')).toMatchObject([
    { title: expect.stringContaining('2 factory jobs') },
  ]);
  expect(lines.filter((line) => line.kind === 'stall')).toEqual([]);
  expect(world.pushes).toEqual([]);
  expect(world.get(asked.data.id).state).toBe('answered'); // only the desktop can settle it

  mac.online();
  await world.advance(MINUTE, SECOND);
  await mac.client.ready();
  await mac.publish(jobs);
  expect(rows().map((row) => row.signal)).toEqual(['live', 'live']);
  expect(world.refused).toEqual([]);
});

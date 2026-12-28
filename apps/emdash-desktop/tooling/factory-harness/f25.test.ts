/** F25, the software half: a full root disk alarms while the factory keeps working on its own. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { machine } from './host-machine';
import { MINUTE, permissionInput, startHostWorld, type HostWorld } from './host-world';

let world: HostWorld;
beforeEach(async () => {
  world = await startHostWorld();
});
afterEach(() => world.stop());

it('alarms after two failing checks, keeps writing, and recovers', async () => {
  const mac = await world.desktop();
  await (await world.pairPhone(mac)).subscribe();
  await world.advance(MINUTE);
  expect(world.deadMan.map(({ url }) => url)).toEqual(['']);

  machine.rootFree = 0;
  await world.advance(5 * MINUTE);
  expect(world.deadMan.at(-1)!.url).toBe(''); // one failure is not an alarm yet
  expect(world.open()).toEqual([]);
  await world.advance(5 * MINUTE);
  expect(world.deadMan.at(-1)!.url).toBe('/fail?reason=disk_low');
  expect(world.open()).toMatchObject([{ kind: 'host', dedupeKey: 'host:disk_low' }]);
  expect(world.pushes).toEqual([]);

  const asked = await mac.client.api.escalations.publish(permissionInput('t1'));
  expect(asked.success).toBe(true);
  await world.restart();
  expect(world.open()).toHaveLength(2); // both were stored

  machine.rootFree = Number.MAX_SAFE_INTEGER;
  await world.advance(11 * MINUTE);
  expect(world.deadMan.at(-1)!.url).toBe('');
  expect(world.open().filter((e) => e.kind === 'host')).toEqual([]);
});

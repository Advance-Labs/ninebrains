/** F6: the same issue synced twice, then closed: one job, then archived. */
import { afterEach, describe, expect, it } from 'vitest';
import { startFactoryWorld, type FactoryWorld } from './factory-world';

let world: FactoryWorld;
afterEach(async () => world?.dispose());

describe.skipIf(process.platform === 'win32')('F6 re-sync and close', () => {
  it('keeps one job through two syncs and archives it when the issue closes', async () => {
    world = await startFactoryWorld();
    // Held, so the job is still unstarted when the issue closes.
    await world.app.gate.pause('user', 'held for the test');
    const job = await world.file(1);
    await world.app.intake.sync();
    expect(world.jobs()).toEqual([job]);

    world.issues.close(1);
    await world.app.intake.sync();

    expect(world.jobs()).toHaveLength(1);
    expect(world.app.brain.listJobs({ role: 'brain', brainId: 'user' })).toEqual([]);
    expect(world.runs).toEqual([]);
  });
});

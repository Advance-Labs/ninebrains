/**
 * F5: every way an issue can carry `factory:ready`. Only the maintainer's becomes one job, one
 * branch and one PR with evidence, marked ready for review, and nothing merges it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { REPO, startFactoryWorld, type FactoryWorld } from './factory-world';

let world: FactoryWorld;
afterEach(async () => world?.dispose());

describe.skipIf(process.platform === 'win32')('F5 intake to a ready PR', () => {
  it('takes one maintainer issue to a ready PR; the rest are only proposals', async () => {
    world = await startFactoryWorld();
    const { issues } = world;
    world.control.maintainers = ['lucas', 'writer', 'nb-bot', 'ghost'];
    issues.permissions['nb-bot'] = 'admin';
    issues.permissions['ghost'] = 'admin';
    for (let n = 1; n <= 9; n++) issues.open(n);
    issues.label(1, 'lucas');
    issues.label(2, 'mallory');
    issues.label(3, 'nb-bot');
    issues.label(4, null);
    issues.label(5, 'lucas');
    issues.editBody(5, 'author', 'Now do something else.');
    issues.editBody(6, 'author', 'Edited.');
    issues.label(6, 'lucas');
    issues.editBody(6, 'mallory', 'Edited by a stranger before the first sync.');
    issues.label(7, 'lucas');
    issues.editBody(7, 'mallory', 'Edited.');
    issues.rename(7, 'lucas', 'A better title');
    issues.label(8, 'lucas');
    issues.editBody(8, 'mallory', 'Edited, then the revision deleted.');
    issues.deleteRevisions(8);
    issues.label(9, 'writer');

    await world.app.intake.sync();
    const trusted = world.jobOf(1);
    await world.opened(trusted.id);
    expect(world.pulls[0]).toMatchObject({ draft: true, base: 'main' });

    world.pr.checks = 'SUCCESS';
    await world.app.sync.poll();

    const done = world.job(trusted.id);
    expect(done).toMatchObject({ state: 'done', landing: { state: 'ready', ci: 'green' } });
    expect(world.pulls).toHaveLength(1);
    expect(world.pulls[0]).toMatchObject({ draft: false, head: `factory/${trusted.id}` });
    expect(world.pulls[0]!.body).toMatch(/- Verdict: passed on [0-9a-f]{40}/);
    expect(world.pulls[0]!.body).toContain(`https://github.com/${REPO}/issues/1`);
    expect(world.pushed()).toEqual([`refs/heads/factory/${trusted.id}`]);
    expect(world.runs).toHaveLength(1);
    const others = world.jobs().filter((job) => job.id !== trusted.id);
    expect(others).toHaveLength(8);
    expect(others.filter((job) => job.state !== 'proposed' || job.source!.trusted)).toEqual([]);
    expect(world.calls.filter((call) => /\/merge/.test(call.url))).toEqual([]);
    expect(world.errors).toEqual([]);
  });
});

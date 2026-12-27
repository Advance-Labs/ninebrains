/**
 * F21b, the disaster recovery half: a host that lost `factory.db` starts from now and sends nothing
 * it had drafted. Upgrade, rollback and the catalog backup run in `container/run.sh`.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MINUTE, startHostWorld } from './host-world';
import { commentEvent, MONITOR, slackTs, startOutside } from './outside';

it('starts empty, reads from now, and resends no draft', async () => {
  const outside = await startOutside();
  const world = await startHostWorld(outside.options);
  try {
    await outside.claude.verdict({ action: 'draft', draftText: 'Yes.' });
    await world.advance(2 * MINUTE);
    const phone = await world.pairPhone(await world.desktop());
    const ask = async (text: string) => {
      const ts = slackTs(world.clock.now());
      outside.slack.messages.push({ channel: 'C1', ts, user: 'UANN', text: `<@UBOT> ${text}` });
      await world.advance(3 * MINUTE);
      return world.open().filter((e) => e.kind === 'draft');
    };
    const [sent] = await ask('Is it fixed?');
    const session = await phone.unlocked();
    const signed = await phone.sign(session, sent!.id, 'send');
    expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: true });
    await vi.waitFor(() => expect(outside.slack.posted).toHaveLength(1));
    expect(await ask('And this one?')).toHaveLength(1); // drafted, never answered
    outside.github.events.unshift(commentEvent(1, 7, '@lucas old', world.clock.now()));

    await world.restart(() => {
      for (const file of ['factory.db', 'factory.db-wal', 'factory.db-shm']) {
        rmSync(join(world.stateDir, file), { force: true });
      }
    });
    world.runtime.monitor.configure(MONITOR); // the desktop sends it again
    await world.advance(10 * MINUTE);

    expect(world.runtime.escalations.list()).toEqual([]);
    expect(world.runtime.fleet.digest(0).filter((l) => l.source !== 'factory')).toEqual([]);
    expect(outside.slack.posted).toHaveLength(1);
    // The phone and the desktop are strangers until they are paired and authorized again.
    await expect(phone.connect()).rejects.toThrow('refused');
    expect(world.runtime.devices.list()).toEqual([]);

    const [fresh] = await ask('A new question');
    expect(fresh).toMatchObject({ state: 'open' });
    expect(outside.slack.posted).toHaveLength(1);
  } finally {
    await world.stop();
    await outside.stop();
  }
});

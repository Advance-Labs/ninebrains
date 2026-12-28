/**
 * F21b, what the phone and Slack see: a host that lost `factory.db`, or got an old copy of it back in
 * a rollback, sends nothing it had drafted. The units, uids and the catalog backup are in
 * `container/run.sh`.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import {
  copyDatabases,
  requestEscalationExpiry,
  restoreDatabases,
} from '../../../workspace-server/src/daemon/host-databases';
import { startFactory } from '../../../workspace-server/src/factory/main';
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

it('expires what a rollback brought back open, and never sends it again', async () => {
  const outside = await startOutside();
  // `startFactory` below runs on the real clock: a draft must not expire there by its age.
  const world = await startHostWorld({ ...outside.options, now: Date.now() });
  try {
    await outside.claude.verdict({ action: 'draft', draftText: 'Yes.' });
    await world.advance(2 * MINUTE);
    const phone = await world.pairPhone(await world.desktop());
    for (const text of ['Is it fixed?', 'And this one?']) {
      const ts = slackTs(world.clock.now());
      outside.slack.messages.push({ channel: 'C1', ts, user: 'UANN', text: `<@UBOT> ${text}` });
      await world.advance(3 * MINUTE);
    }
    const drafts = world.open().map(({ id }) => id);
    expect(drafts).toHaveLength(2);

    // The upgrade's copy still has both open. The new version then moves the schema, and sends one.
    const file = join(world.stateDir, 'factory.db');
    await copyDatabases('1', [file]);
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE a_later_migration (x)');
    db.close();
    const session = await phone.unlocked();
    const signed = await phone.sign(session, drafts[0]!, 'send');
    expect(await session.wire.escalations.answer(signed)).toMatchObject({ success: true });
    await vi.waitFor(() => expect(outside.slack.posted).toHaveLength(1));

    await world.restart(async () => {
      expect(await restoreDatabases('1', [file])).toEqual(['factory.db']);
      const states = () => {
        const old = new DatabaseSync(file, { readOnly: true });
        const rows = old.prepare('SELECT * FROM escalations').all();
        old.close();
        return rows.map((row) => String(row['data']).match(/"state":"\w+"/)![0]);
      };
      expect(states()).toEqual(Array(2).fill('"state":"open"'));
      await requestEscalationExpiry(world.stateDir);
      const socketPath = join(world.dir, 'status', 's.sock');
      const factory = await startFactory({
        stateDir: world.stateDir,
        socketPath,
        appVersion: '0.1.0',
      });
      await factory.dispose();
    });

    expect(world.open()).toEqual([]);
    for (const id of drafts) expect(world.get(id).state).toBe('expired');
    await world.advance(10 * MINUTE);
    expect(world.open()).toEqual([]);
    expect(outside.slack.posted).toHaveLength(1);
  } finally {
    await world.stop();
    await outside.stop();
  }
});

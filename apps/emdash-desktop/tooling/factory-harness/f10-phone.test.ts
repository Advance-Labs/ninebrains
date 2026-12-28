/**
 * F10, stage C: what the phone hears of attended Claude TUI sessions. From the hook command through
 * the app's own filter and bridge to a real push and the phone's choices.
 *
 * Not passed for the elicitation dialog: the defect of `f10.test.ts` hides it here too.
 */
import { openFixture } from '@tooling/utils/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EscalationBridge,
  ESCALATION_BRIDGE_TICK_MS,
} from '@core/features/escalations/node/escalation-bridge';
import { createVerdictRecords } from '@core/features/escalations/node/verdict-records';
import { loadQuestions } from '@main/bootstrap/boot/ninebrains/create-factory-host';
import { createEscalationPublisher } from '@main/bootstrap/boot/ninebrains/escalation-publisher';
import { phoneChoices } from '../../../mobile/src/needs-you/answer';
import { startDesktop, type Desktop } from './desktop';
import { startHostWorld, type HostWorld } from './host-world';

let desktop: Desktop | undefined;
let world: HostWorld | undefined;
afterEach(async () => {
  await world?.stop();
  await desktop?.stop();
  world = desktop = undefined;
});

/** Four sessions, one of each notice, and what the phone was told about them. */
async function heardByPhone() {
  const app = (desktop = await startDesktop());
  const host = (world = await startHostWorld());
  const mac = await host.desktop();
  const phone = await host.pairPhone(mac);
  await phone.subscribe();
  const { db: records, close } = await openFixture('empty');
  host.cleanups.push(close);
  const bridge = new EscalationBridge({
    publisher: createEscalationPublisher(mac.client),
    rpId: mac.client.host,
    pinnedPhone: (id) => mac.pinned.get(id),
    records: createVerdictRecords(records),
    permissions: async () => [],
    questions: () => loadQuestions({ db: app.db as never, localSignals: app.signals! }, true),
    resolvePermission: async () => false,
    clock: host.clock,
    onError: (error) => {
      throw error;
    },
  });
  host.cleanups.push(bridge.start());

  const start = async (name: string) => {
    const session = await app.startSession(name);
    await session.prompt();
    await app.status(session, 'working');
    return session;
  };
  const [finished, idle] = [await start('finished'), await start('idle')];
  const [permission, dialog] = [await start('permission'), await start('dialog')];
  await finished.stop();
  await app.status(finished, 'completed');
  await idle.idlePrompt();
  await permission.permissionPrompt();
  await dialog.elicitationDialog();
  for (const session of [idle, permission, dialog]) await app.status(session, 'awaiting-input');

  await vi.waitFor(async () => {
    await host.advance(ESCALATION_BRIDGE_TICK_MS, ESCALATION_BRIDGE_TICK_MS);
    expect(host.open().length).toBeGreaterThan(0);
    expect(host.pushes.length).toBeGreaterThan(0);
  });
  for (let i = 0; i < 3; i++) await host.advance(ESCALATION_BRIDGE_TICK_MS);
  return { open: host.open(), pushes: host.pushes };
}

describe.skipIf(process.platform === 'win32')('F10 on the phone', () => {
  it('is told once about a permission prompt, not about an idle or finished one', async () => {
    const { open, pushes } = await heardByPhone();
    expect(open.map((e) => e.subject.taskId)).toContain('permission');
    expect(open.map((e) => e.subject.taskId)).not.toContain('idle');
    expect(open.map((e) => e.subject.taskId)).not.toContain('finished');
    for (const escalation of open) {
      expect(escalation.kind).toBe('question');
      expect(phoneChoices(escalation).map(({ id }) => id)).toEqual(['later']); // no answer path
    }
    expect(pushes.map(({ payload }) => payload.kind)).toEqual(['needs_you']);
  });

  it.fails('KNOWN DEFECT: is told about an elicitation dialog as well', async () => {
    const { open } = await heardByPhone();
    expect(new Set(open.map((e) => e.subject.taskId))).toEqual(new Set(['dialog', 'permission']));
  });
});

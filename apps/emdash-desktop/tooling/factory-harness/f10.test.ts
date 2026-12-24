/**
 * F10, stage A: attended Claude TUI sessions that block, fail, finish, flap, block while focused
 * and sleep. The stage C part (the answerless phone notice) belongs to I-C.
 *
 * F10 has NOT passed. Two gaps belong to other lanes, each written below as `it.fails` with the
 * required assertions. Drop `.fails` with the fix.
 * - An elicitation dialog is read as `idle_prompt` (provider plugin).
 * - The product renderer never fills Mission Control's `localSignals` from the escalations live
 *   model, so a stall reaches no row (see `desktop.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDesktop, type Desktop } from './desktop';

const BATCH_WAIT = { timeout: 5_000 };

let desktop: Desktop;
afterEach(async () => desktop?.stop());

const needsYou = () => desktop.published().filter((n) => n.kind === 'mission-control.needs-you');
const kinds = () => desktop.published().map((n) => n.kind);

describe.skipIf(process.platform === 'win32')('F10 attended sessions', () => {
  it('puts each blocker in Needs you with one notification that opens its row', async () => {
    desktop = await startDesktop();
    const permission = await desktop.startSession('permission');
    const failed = await desktop.startSession('failed');
    await permission.prompt();
    await failed.prompt();
    await desktop.status(permission, 'working');
    await desktop.status(failed, 'working');
    await desktop.run(1);

    await permission.permissionPrompt();
    await failed.error();
    await desktop.status(permission, 'awaiting-input');
    await desktop.status(failed, 'error');
    await desktop.run(3);

    expect(
      desktop
        .groups()
        .needs_you.map((r) => r.id)
        .sort()
    ).toEqual(['failed', 'permission']);
    expect(needsYou().map((n) => n.target)).toEqual(
      expect.arrayContaining(
        [permission, failed].map((s) => ({
          kind: 'task',
          projectId: 'project-1',
          taskId: s.taskId,
          conversationId: s.conversationId,
        }))
      )
    );
    expect(needsYou()).toHaveLength(2);
    expect(kinds()).not.toContain('agent-attention');
    await vi.waitFor(() => expect(desktop.delivered).toHaveLength(2), BATCH_WAIT);
    expect(desktop.delivered.map((n) => n.sound)).toEqual(['needs_attention', 'needs_attention']);
  });

  // Ninebrains: known defect, for the provider owner. `parseClaudeNotification` ignores
  // `notification_type`.
  it.fails('KNOWN DEFECT: puts an elicitation dialog in Needs you with one notification', async () => {
    desktop = await startDesktop();
    const session = await desktop.startSession('elicitation');
    await session.prompt();
    await desktop.status(session, 'working');
    await session.elicitationDialog();
    await desktop.status(session, 'awaiting-input');
    await desktop.run(1);

    expect(desktop.row('elicitation').group).toBe('needs_you');
    expect(needsYou().map((n) => n.target)).toEqual([
      {
        kind: 'task',
        projectId: 'project-1',
        taskId: session.taskId,
        conversationId: session.conversationId,
      },
    ]);
  });

  it.each([true, false])(
    'announces a finished turn as today (Mission Control %s)',
    async (missionControl) => {
      desktop = await startDesktop({ missionControl });
      const session = await desktop.startSession('finished');
      await session.prompt();
      await desktop.status(session, 'working');
      await session.stop();
      await desktop.status(session, 'completed');

      await vi.waitFor(() => expect(desktop.delivered).toHaveLength(1), BATCH_WAIT);
      expect(desktop.delivered[0]).toMatchObject({
        kind: 'agent-complete',
        title: 'Claude Code - finished',
        body: 'Your agent has finished working',
        sound: 'task_complete',
      });
      expect(needsYou()).toEqual([]);
    }
  );

  it('keeps a finished turn as "your turn" through the idle prompt until it is opened', async () => {
    desktop = await startDesktop();
    const session = await desktop.startSession('finished');
    await session.prompt();
    await desktop.status(session, 'working');
    await session.stop();
    await desktop.status(session, 'completed');
    const yourTurn = { group: 'ready_for_review', signal: 'live', activity: 'your turn' };
    expect(desktop.row('finished')).toMatchObject(yourTurn);

    await desktop.run(1);
    await session.idlePrompt();
    await desktop.status(session, 'awaiting-input');
    await desktop.run(1);
    expect(desktop.row('finished')).toMatchObject(yourTurn);
    expect(kinds()).toEqual(['agent-complete']);

    await desktop.open(session);
    expect(desktop.row('finished')).toMatchObject({ group: 'done', signal: 'live' });
  });

  it('stays quiet while a session flaps, then notifies once when it blocks', async () => {
    desktop = await startDesktop();
    const session = await desktop.startSession('flapping');
    for (let turn = 0; turn < 3; turn++) {
      await session.prompt();
      await desktop.status(session, 'working');
      await desktop.run(1);
      await session.idlePrompt();
      await desktop.status(session, 'awaiting-input');
      await desktop.run(1);
    }
    expect(kinds()).toEqual([]);

    await session.prompt();
    await desktop.status(session, 'working');
    await session.permissionPrompt();
    await desktop.status(session, 'awaiting-input');
    await desktop.run(5);
    expect(kinds()).toEqual(['mission-control.needs-you']);
  });

  it('does not notify for the task on screen', async () => {
    desktop = await startDesktop();
    const session = await desktop.startSession('focused');
    await session.prompt();
    await desktop.status(session, 'working');
    await desktop.open(session);
    await session.permissionPrompt();
    await desktop.status(session, 'awaiting-input');
    await desktop.run(2);

    expect(desktop.row('focused').group).toBe('needs_you');
    expect(kinds()).toEqual([]);
  });

  const startWorking = async (names: string[]) => {
    desktop = await startDesktop();
    for (const name of names) {
      const session = await desktop.startSession(name);
      await session.prompt();
      await desktop.status(session, 'working');
    }
    await desktop.run(1);
  };

  it('raises no stall on wake and notifies only in the second window', async () => {
    await startWorking(['one', 'two']);
    const stalls = () => Object.values(desktop.localTasks()).map((t) => t.stall);

    await desktop.sleep(60);
    expect(stalls()).toEqual([]);

    await desktop.run(16);
    expect(stalls()).toEqual(['first', 'first']);
    expect(kinds()).toEqual([]);

    await desktop.run(15);
    expect(stalls()).toEqual(['second', 'second']);
    expect(needsYou().map((n) => n.body)).toEqual([
      'Your agent has stalled',
      'Your agent has stalled',
    ]);
    expect(kinds()).toHaveLength(2);
  });

  // Ninebrains: known gap, for V-01 or E-05. No renderer subscription to the signals live model.
  it.fails('KNOWN GAP: shows a stall on its row, in Needs you in the second window', async () => {
    await startWorking(['one']);
    await desktop.run(16);
    expect(desktop.row('one')).toMatchObject({ group: 'working', stall: 'first' });

    // Row state only: the drawer offers Stop and Open task for it, and there is no nudge.
    await desktop.run(15);
    expect(desktop.row('one')).toMatchObject({
      group: 'needs_you',
      stall: 'second',
      activity: 'stalled',
    });
  });
});

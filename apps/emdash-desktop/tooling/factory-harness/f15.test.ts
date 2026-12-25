/**
 * F15, the stage A part: the desktop goes quiet. Rows that the desktop derived are re-derived from
 * their signals on a host clock, with the deriver the host will use. Publishing, the "waiting for
 * the desktop" text, pushes and the `desktop_offline` digest line are I-C's.
 */
import {
  deriveFleetGroup,
  FLEET_STALE_AFTER_MS,
  type FleetInput,
  type FleetSignals,
} from '@emdash/core/runtimes/factory/api';
import { afterEach, describe, expect, it } from 'vitest';
import { startDesktop, type Desktop } from './desktop';

let desktop: Desktop;
afterEach(async () => desktop?.stop());

describe.skipIf(process.platform === 'win32')('F15 desktop stops publishing', () => {
  it('turns rows no_signal after 60 s without a stall, an answered one to Working', async () => {
    desktop = await startDesktop();
    const names = ['job-a', 'job-b', 'answered'];
    const sessions = [];
    for (const name of names) {
      const session = await desktop.startSession(name);
      sessions.push(session);
      await session.prompt();
      await desktop.status(session, 'working');
    }
    for (const taskId of ['job-a', 'job-b']) {
      desktop.jobs.push({
        id: taskId,
        projectId: 'project-1',
        title: taskId,
        state: 'running',
        reason: null,
        updatedAt: Date.now(),
        taskId,
        proposed: false,
        landing: null,
      });
    }
    await sessions[2]!.permissionPrompt();
    await desktop.status(sessions[2]!, 'awaiting-input');
    await desktop.run(1);

    const publishedAt = Date.now();
    const published = desktop.rows().map((row) => {
      const data = desktop.conversations.get(row.conversationId!)!.data;
      const signals: FleetSignals = {
        job: row.jobId ? { state: 'running', proposed: false } : null,
        agent: { status: data.status, notificationType: data.notificationType, seen: data.seen },
        landing: null,
        stall: row.stall,
      };
      return { row, signals };
    });
    expect(published.map(({ row }) => row.group)).toEqual(['working', 'working', 'needs_you']);

    const onHost = (after: number) =>
      published.map(({ row, signals }) => {
        const escalations: FleetInput['escalations'] =
          row.id === 'answered'
            ? [{ kind: 'permission', state: 'answered', urgency: 'normal' }]
            : [];
        return deriveFleetGroup({
          ...signals,
          now: publishedAt + after,
          receivedAt: publishedAt,
          previousGroup: row.group,
          escalations,
        });
      });

    const quiet = { group: 'working', signal: 'no_signal' };
    expect(onHost(FLEET_STALE_AFTER_MS + 1)).toEqual([quiet, quiet, quiet]);
    expect(onHost(30 * 60_000)).toEqual([quiet, quiet, quiet]);
    expect(published.map(({ signals }) => signals.stall)).toEqual([null, null, null]);
  });
});

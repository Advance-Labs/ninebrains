import { describe, expect, it, vi } from 'vitest';
import { installJobBlockedNotifications } from './job-blocked';

vi.mock('@core/primitives/app-identity/api/fork-flags', () => ({ MISSION_CONTROL_ENABLED: true }));

type Deps = Parameters<typeof installJobBlockedNotifications>[1];

/** Ninebrains: with Mission Control on, a blocked job with a task is notified as needs-you. */
describe('installJobBlockedNotifications with Mission Control', () => {
  it('publishes only for a job that has no task to show in Needs you', async () => {
    const publish = vi.fn();
    let emit: (event: unknown) => void = () => {};
    const resolveTarget = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'task', projectId: 'p', taskId: 't', conversationId: 'c' })
      .mockResolvedValue(undefined);
    installJobBlockedNotifications(
      { publish },
      {
        events: { on: (_type: string, fn: never) => ((emit = fn), () => {}) } as Deps['events'],
        resolveTarget,
      }
    );
    const event = { job: { id: 'j1', title: 'Ship it', updatedAt: 1 }, reason: 'tests failed' };
    emit(event);
    emit(event);
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![0].target).toEqual({ kind: 'none' });

    // A factory job is always needs-you's, also without a task (features/escalations).
    emit({ ...event, job: { ...event.job, source: { kind: 'manual' } } });
    await new Promise((resolve) => setTimeout(resolve));
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

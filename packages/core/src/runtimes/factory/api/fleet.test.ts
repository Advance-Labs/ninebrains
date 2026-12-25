import { JOB_STATES, landingStates } from '@ninebrains/brain-core/types';
import { describe, expect, it } from 'vitest';
import {
  deriveFleetGroup,
  fleetRowSchema,
  type FleetGroup,
  type FleetInput,
  type FleetRow,
} from './fleet';

type Agent = NonNullable<FleetInput['agent']>;

const base: FleetInput = {
  job: null,
  agent: null,
  landing: null,
  stall: null,
  now: 1_000_000,
  previousGroup: null,
  receivedAt: null,
  escalations: [],
};
const agent = (status: Agent['status'], extra: Partial<Agent> = {}): Agent => ({
  status,
  notificationType: null,
  seen: false,
  ...extra,
});
const job = (state: (typeof JOB_STATES)[number]) => ({ state, proposed: false });
const landing = (state: (typeof landingStates)[number]) => ({ state, ci: 'none' as const });
const derive = (input: Partial<FleetInput>) => deriveFleetGroup({ ...base, ...input });
const live = (group: FleetGroup) => ({ group, signal: 'live' as const });
const none = (group: FleetGroup) => ({ group, signal: 'no_signal' as const });
const open = (kind: 'permission' | 'question' | 'draft' | 'host') => [
  { kind, state: 'open' as const, urgency: 'normal' as const },
];

describe('deriveFleetGroup', () => {
  it('row 1: proposed and archived jobs are not rows', () => {
    expect(derive({ job: { state: 'proposed', proposed: true } })).toBeNull();
    expect(derive({ job: { state: 'done', proposed: false, archived: true } })).toBeNull();
  });

  it('row 2: stale rows are no_signal after 60 s of receivedAt', () => {
    const stale = { job: job('running'), now: 100_000, receivedAt: 39_999 };
    expect(derive(stale)).toEqual(none('working'));
    expect(derive({ ...stale, receivedAt: 40_000 })).toEqual(live('working'));
    expect(derive({ ...stale, previousGroup: 'done' })).toEqual(none('done'));
    expect(derive({ ...stale, escalations: open('question') })).toEqual(none('needs_you'));
    expect(
      derive({
        ...stale,
        previousGroup: 'needs_you',
        escalations: [{ kind: 'permission', state: 'answered', urgency: 'normal' }],
      })
    ).toEqual(none('working'));
  });

  it('row 3: nothing known', () => {
    expect(derive({})).toEqual(none('done'));
    expect(derive({ previousGroup: 'working', stall: 'second' })).toEqual(none('working'));
  });

  it('row 4: only an open permission or question places a row in Needs you', () => {
    const running = { job: job('running') };
    expect(derive({ ...running, escalations: open('permission') })).toEqual(live('needs_you'));
    expect(derive({ ...running, escalations: open('question') })).toEqual(live('needs_you'));
    expect(derive({ ...running, escalations: open('draft') })).toEqual(live('working'));
    expect(derive({ ...running, escalations: open('host') })).toEqual(live('working'));
    expect(
      derive({
        ...running,
        escalations: [{ kind: 'question', state: 'answered', urgency: 'normal' }],
      })
    ).toEqual(live('working'));
  });

  it.each<[string, Partial<Agent>, FleetGroup]>([
    ['error', { status: 'error' }, 'needs_you'],
    ['awaiting-input', { status: 'awaiting-input' }, 'needs_you'],
    ['awaiting-input', { notificationType: 'permission_prompt' }, 'needs_you'],
    ['awaiting-input', { notificationType: 'elicitation_dialog' }, 'needs_you'],
    ['awaiting-input', { notificationType: 'something_new' }, 'needs_you'],
    ['awaiting-input', { notificationType: 'idle_prompt' }, 'ready_for_review'],
    ['awaiting-input', { notificationType: 'idle_prompt', seen: true }, 'done'],
    ['completed', {}, 'ready_for_review'],
    ['completed', { seen: true }, 'done'],
    ['working', {}, 'working'],
    ['idle', {}, 'done'],
  ])('rows 5, 8, 9, 10: agent %s %o -> %s', (status, extra, group) => {
    const value = agent((extra.status ?? status) as Agent['status'], extra);
    expect(derive({ agent: value })).toEqual(live(group));
  });

  it('row 5: a second stall is a blocker, a first one is not', () => {
    const running = { job: job('running'), agent: agent('working') };
    expect(derive({ ...running, stall: 'second' })).toEqual(live('needs_you'));
    expect(derive({ ...running, stall: 'first' })).toEqual(live('working'));
  });

  it.each<[(typeof JOB_STATES)[number], FleetGroup]>([
    ['ready', 'working'],
    ['claimed', 'working'],
    ['running', 'working'],
    ['verifying', 'working'],
    ['done', 'done'],
    ['blocked', 'needs_you'],
    ['failed', 'needs_you'],
  ])('rows 6, 9, 10: job %s -> %s', (state, group) => {
    expect(derive({ job: job(state) })).toEqual(live(group));
  });

  it('row 11: an unmatched input keeps the previous group', () => {
    expect(derive({ job: job('proposed') })).toEqual(none('working'));
    expect(derive({ job: job('proposed'), previousGroup: 'done' })).toEqual(none('done'));
  });

  it.each<[(typeof landingStates)[number], FleetGroup]>([
    ['branch', 'working'],
    ['pr_open', 'working'],
    ['ci_pending', 'working'],
    ['ready', 'ready_for_review'],
    ['needs_human', 'needs_you'],
    ['landed', 'done'],
    ['closed', 'done'],
  ])('rows 6, 7, 9, 10: landing %s on a done job -> %s', (state, group) => {
    expect(derive({ job: job('done'), landing: landing(state) })).toEqual(live(group));
  });

  it('a finished turn does not hide a queued job once seen', () => {
    expect(derive({ job: job('ready'), agent: agent('completed', { seen: true }) })).toEqual(
      live('working')
    );
  });
});

describe('fleetRowSchema', () => {
  const row: FleetRow = {
    id: 'job:j1',
    name: 'Fix the thing',
    activity: 'your turn',
    group: 'ready_for_review',
    signal: 'live',
    sinceMs: 1,
    signals: { job: job('done'), agent: null, landing: landing('ready'), stall: null },
    pr: { number: 3, url: 'https://example.test/pr/3', ci: 'green' },
    diff: { added: 1, removed: 0 },
    tier: 'low',
    escalationIds: [],
    sourceDeviceId: 'desk',
    receivedAt: null,
  };

  it('round-trips through JSON', () => {
    expect(fleetRowSchema.parse(JSON.parse(JSON.stringify(row)))).toEqual(row);
  });

  it('caps activity at 120 characters', () => {
    expect(fleetRowSchema.safeParse({ ...row, activity: 'x'.repeat(121) }).success).toBe(false);
  });
});

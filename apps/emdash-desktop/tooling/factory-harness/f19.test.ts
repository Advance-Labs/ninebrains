/** F19: one scripted day. Almost all of it is a digest line, and the phone rings twice. */
import {
  DIGEST_LINES,
  foldDigest,
  groupDigest,
  type FleetRow,
} from '@emdash/core/runtimes/factory/api';
import { afterEach, expect, it, vi } from 'vitest';
import { cliReply } from '../../../../packages/core/src/runtimes/factory/node/triage/fake-claude';
import day from './f19-day.json';
import { machine, resetMachine } from './host-machine';
import {
  HOUR,
  jobRow,
  MINUTE,
  permissionInput,
  SECOND,
  startHostWorld,
  type HostWorld,
} from './host-world';
import {
  commentEvent,
  prEvent,
  REPO,
  reviewRequest,
  slackTs,
  startOutside,
  type Outside,
} from './outside';

type Entry = (typeof day)[number];
/** A Thursday in Toronto, five hours behind UTC. */
const MIDNIGHT = Date.parse('2026-12-03T05:00:00Z');
const at = (time: string) => {
  const [hours, minutes] = time.split(':').map(Number);
  return MIDNIGHT + hours! * HOUR + minutes! * MINUTE;
};

let outside: Outside;
let world: HostWorld;
/** Where the finished pull request was listed. */
let ready: FleetRow['group'] | undefined;
afterEach(async () => {
  await world.stop();
  await outside.stop();
});

async function live() {
  outside = await startOutside();
  world = await startHostWorld({ ...outside.options, now: at('08:00') });
  const mac = await world.desktop();
  const phone = await world.pairPhone(mac);
  await phone.subscribe();

  const rows = new Map<string, FleetRow>();
  let active = true;
  let pause: {
    paused: boolean;
    reason: string | null;
    at: number | null;
    source: 'budget' | null;
  } = { paused: false, reason: null, at: null, source: null };
  const row = (id: string, signals: Partial<FleetRow['signals']>, over: Partial<FleetRow> = {}) =>
    rows.set(id, jobRow(id, { ...over, signals: { ...jobRow(id).signals, ...signals } }));

  let comments = 0;
  const verdict = (entry: Entry) =>
    'verdict' in entry && entry.verdict ? outside.claude.verdict(entry.verdict) : undefined;
  const handlers: Record<string, (entry: Entry, now: number) => unknown> = {
    github_comment(entry, now) {
      outside.github.events.unshift(commentEvent(++comments, entry.number!, entry.text!, now));
      return verdict(entry);
    },
    github_pr: (e, now) => outside.github.events.unshift(prEvent(e.number!, now, e.action)),
    review_requested: (e, now) =>
      outside.github.reviews.push(reviewRequest(e.number!, e.text!, now)),
    ci_red(_, now) {
      const completed_at = new Date(now).toISOString();
      outside.github.checks.push(
        ...['test', 'lint'].map((name) => ({
          name,
          head_sha: 'f00',
          conclusion: 'failure',
          completed_at,
          html_url: null,
        }))
      );
    },
    slack(entry, now) {
      const { channel, user, text } = entry as Required<Entry>;
      const ts = slackTs(now + outside.slack.messages.length);
      outside.slack.messages.push({ channel, ts, user, text });
      return verdict(entry);
    },
    linear_ready: ({ identifier, title }, now) =>
      outside.linear.issues.push({
        identifier: identifier!,
        title: title!,
        at: now,
        labels: ['factory:ready'],
      }),
    triage_limited: ({ minutes }, now) =>
      outside.claude.replyWith(
        JSON.stringify([
          { type: 'system', subtype: 'init', tools: [], mcp_servers: [] },
          {
            type: 'rate_limit_event',
            rate_limit_info: { status: 'rejected', resetsAt: now / 1000 + minutes! * 60 },
          },
          ...(JSON.parse(cliReply({ is_error: true, api_error_status: 429 }, [])) as object[]),
        ]),
        1
      ),
    async disk_low() {
      const checks = world.deadMan.length;
      machine.rootFree = 1;
      await vi.waitFor(async () => {
        await world.advance(30 * SECOND);
        expect(world.deadMan.length).toBeGreaterThan(checks);
      });
      resetMachine();
    },
    job({ id, state }) {
      const url = `https://github.com/${REPO}/pull/900`;
      if (state !== 'ready_pr') {
        return row(id!, { job: { state: state as 'running' | 'blocked', proposed: false } });
      }
      return row(
        id!,
        {
          job: { state: 'verifying', proposed: false },
          landing: { state: 'ready', ci: 'green' },
        },
        { pr: { number: 900, url, ci: 'green' } }
      );
    },
    permission: ({ task }, now) =>
      mac.client.api.escalations.publish(permissionInput(task!, { toolCallId: `tool-${now}` })),
    away: () => {
      ready ??= world.runtime.fleet.rows().find(({ id }) => id === 't1')?.group;
      active = false;
    },
    back: () => (active = true),
    pr_cap: (_, now) =>
      (pause = { paused: true, reason: '3 open pull requests', at: now, source: 'budget' }),
    resume: () => (pause = { paused: false, reason: null, at: null, source: null }),
    budget: (_, now) => (pause = { paused: true, reason: '$10 a day', at: now, source: 'budget' }),
  };

  for (const entry of day) {
    const due = at(entry.at);
    while (world.clock.now() < due) {
      await mac.publish([...rows.values()], { idleMs: active ? 0 : HOUR, pause });
      await world.advance(Math.min(30 * SECOND, due - world.clock.now()));
    }
    await mac.publish([...rows.values()], { idleMs: active ? 0 : HOUR, pause });
    await handlers[entry.type]!(entry, world.clock.now());
  }
  while (world.clock.now() < at('24:00')) {
    await mac.publish([...rows.values()], { idleMs: HOUR, pause });
    await world.advance(30 * SECOND);
  }
  return { mac, phone };
}

it(
  'a whole day is two pushes, and a digest that folds to 15 lines',
  { timeout: 120_000 },
  async () => {
    const count = (type: string) => day.filter((entry) => entry.type === type).length;
    expect(
      count('github_comment') + count('github_pr') + count('review_requested')
    ).toBeGreaterThan(45);
    expect(count('slack')).toBe(30);

    const { phone } = await live();

    // The first leaves at once, and the two inside its window fold into one.
    expect(world.pushes).toMatchObject([
      { at: at('14:30'), payload: { kind: 'needs_you', count: 1 } },
      { payload: { kind: 'needs_you', count: 2, ref: null } },
    ]);
    expect(world.pushes[1]!.at - at('14:40')).toBeLessThanOrEqual(MINUTE);

    const { wire } = await phone.unlocked();
    const listed = await wire.digest.list({ since: 0 });
    if (!listed.success) throw new Error(listed.error.type);
    const lines = groupDigest(listed.data);
    // 16 subjects. Both clients render `foldDigest` of them: `mission-control.browser.test.tsx`
    // and mobile's `fleet.browser.test.tsx` count the lines on screen.
    expect(lines).toHaveLength(16);
    const { shown, more } = foldDigest(lines);
    expect(shown.length + 1).toBeLessThanOrEqual(DIGEST_LINES);
    expect(more).toBe(2);
    const of = (kind: string) => lines.filter((line) => line.kind === kind);
    expect(of('proposal')).toHaveLength(4); // 3 labeled issues, and one asked for in chat
    expect(of('blocked')).toHaveLength(2);
    expect(lines.filter((line) => line.subjectKey === 'pause')).toHaveLength(1);
    expect(lines.filter((line) => line.title.startsWith('CI is red'))).toHaveLength(1);
    expect(lines.filter((line) => line.url?.endsWith('/pull/900'))).toEqual([]);

    // The host re-derives what the phone lists; the desktop has been gone for a few hours by now.
    expect(ready).toBe('ready_for_review');

    expect(world.deadMan.length).toBeGreaterThan(100);
    expect(world.deadMan.filter(({ url }) => url.includes('fail'))).toEqual([]);
    expect(world.runtime.escalations.list().filter((e) => e.kind === 'host')).toEqual([]);
    expect(outside.slack.posted).toEqual([]);
    expect(world.refused).toEqual([]);
    expect(world.runtime.monitor.status().triage.error).toBeNull();
  }
);

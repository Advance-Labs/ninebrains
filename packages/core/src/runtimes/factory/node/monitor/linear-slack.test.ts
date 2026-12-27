/** The Linear and Slack sources against local fake servers, through the store they persist in. */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryEvent } from '../../api/events';
import { factoryEventSchema, proposalSchema } from '../../api/events';
import { createInMemoryEscalations } from '../../api/fakes/escalations';
import {
  createFakeAuditLog,
  createFakeSecretStore,
  createFakeTokenMinter,
  createFakeTriageModel,
} from '../../api/fakes/ports';
import {
  createInMemoryFleet,
  createInMemoryHeartbeat,
  createInMemoryProposals,
} from '../../api/fakes/services';
import type { MonitorConfig } from '../../api/monitor';
import { createMonitor } from './index';

const START = Date.parse('2026-12-27T12:00:00.000Z');
const MINUTE = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const slackTs = (at: number) => (at / 1000).toFixed(6);
// Built by concatenation so no scanner reads them as tokens.
const botToken = ['xoxb', 'fixture'].join('-');
const linearSecret = JSON.stringify({ access_token: 'lin-fixture', scope: 'read comments:create' });

const sources: MonitorConfig = {
  github: { orgs: [], user: 'lucas', sendAllowed: false },
  linear: null,
  slack: null,
};
const linear: MonitorConfig = { ...sources, linear: { teams: ['ADV'], sendAllowed: false } };
const slack: MonitorConfig = {
  ...sources,
  slack: { channels: ['C1'], dmsAndMentionsOnly: true, user: 'ULUCAS', sendAllowed: false },
};

type Handler = (
  request: IncomingMessage,
  body: string
) => { status?: number; headers?: Record<string, string>; body: unknown };

let dir: string;
const closers: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monitor-'));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(dir, { recursive: true, force: true });
});

async function serve(handler: Handler) {
  const calls: { path: string; params: URLSearchParams; body: string; auth: string }[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const url = new URL(request.url!, 'http://fake');
      calls.push({
        path: url.pathname,
        params: url.searchParams,
        body,
        auth: request.headers.authorization ?? '',
      });
      const reply = handler(request, body);
      response.writeHead(reply.status ?? 200, {
        'content-type': 'application/json',
        ...reply.headers,
      });
      response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closers.push(() => new Promise((done) => server.close(done)));
  return { calls, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const POLLS = ['/conversations.history', 'SentinelIssues'];
const polls = (server: { calls: { path: string; body: string }[] }) =>
  server.calls.filter((c) => POLLS.some((poll) => c.path === poll || c.body.includes(poll))).length;

async function start(options: {
  url: string;
  clock: ManualClock;
  config?: MonitorConfig;
  tokens?: { slack?: string | null; linear?: string | null };
}) {
  const { url, clock, config, tokens = {} } = options;
  const secrets = createFakeSecretStore();
  if (tokens.slack !== null) await secrets.set('slack-bot-token', tokens.slack ?? botToken);
  if (tokens.linear !== null) await secrets.set('linear-api-key', tokens.linear ?? linearSecret);
  const base = { clock, config: { stateDir: dir }, audit: createFakeAuditLog() };
  const heartbeat = createInMemoryHeartbeat(base);
  const escalations = createInMemoryEscalations({ ...base, onDigest: () => {} });
  const proposals = createInMemoryProposals();
  const events: FactoryEvent[] = [];
  const schedule = vi.spyOn(clock, 'schedule');
  const monitor = createMonitor(
    {
      ...base,
      heartbeat,
      escalations,
      proposals,
      secrets,
      fleet: createInMemoryFleet({ ...base, escalations }),
      tokenMinter: createFakeTokenMinter(),
      triage: createFakeTriageModel(),
    },
    {
      async fetch(input, init) {
        const real = /^https:\/\/(slack\.com\/api|api\.linear\.app)(?=\/)/;
        if (!real.test(String(input))) throw new Error(`no fake for ${String(input)}`);
        return fetch(String(input).replace(real, url), init);
      },
    }
  );
  monitor.onEvent((event) => void events.push(event));
  if (config) monitor.configure(config);
  /** Each round schedules the next when it is done. Not GitHub's (1 min) or the identity retry. */
  const rounds = () =>
    schedule.mock.calls.filter(([delay]) => delay !== MINUTE && delay !== 10 * MINUTE).length;
  const advance = async (ms: number) => {
    const before = rounds();
    await clock.advanceBy(ms);
    await vi.waitFor(() => expect(rounds()).toBeGreaterThan(before));
  };
  await advance(0);
  let stopped = false;
  const stop = async () => {
    if (!stopped) await monitor.dispose();
    stopped = true;
  };
  closers.push(stop);
  return { monitor, events, heartbeat, proposals, advance, stop };
}

interface FakeIssue {
  identifier: string;
  createdAt: number;
  updatedAt: number;
  title?: string;
  description?: string;
  labels?: string[];
  assignee?: string;
  assignedAt?: number;
  /** When the history entry was created that Linear grouped the assignment into. */
  groupedInto?: number;
  state?: string;
}
interface FakeComment {
  id: string;
  body: string;
  createdAt: number;
  user: string | null;
}

/** Answers like Linear: filters by the `$since` it is sent, newest first, `size` per page. */
function linearApi(state: { issues: FakeIssue[]; comments: FakeComment[]; size?: number }) {
  return (_request: IncomingMessage, body: string) => {
    const { query, variables } = JSON.parse(body) as {
      query: string;
      variables: { team: string; since: string; after: string | null };
    };
    const person = (name: string) => ({ id: name, name, displayName: name });
    if (!query.includes('Sentinel')) {
      return { body: { data: { viewer: { ...person('sentinel'), app: true } } } }; // identity check
    }
    const since = Date.parse(variables.since);
    const all = query.includes('SentinelIssues')
      ? state.issues
          .filter((i) => i.updatedAt > since)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((i) => ({
            id: `uuid-${i.identifier}`,
            identifier: i.identifier,
            title: i.title ?? 'A title',
            description: i.description ?? null,
            url: `https://linear.app/x/issue/${i.identifier}`,
            createdAt: iso(i.createdAt),
            updatedAt: iso(i.updatedAt),
            state: { type: i.state ?? 'unstarted' },
            creator: person('ann'),
            assignee: i.assignee ? person(i.assignee) : null,
            labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
            history: {
              nodes: i.assignedAt
                ? [
                    {
                      id: `history-${i.groupedInto ?? i.assignedAt}`,
                      createdAt: iso(i.groupedInto ?? i.assignedAt),
                      updatedAt: iso(i.groupedInto ? i.updatedAt : i.assignedAt),
                      actor: person('ann'),
                      toAssignee: person(i.assignee!),
                    },
                  ]
                : [],
            },
          }))
      : state.comments
          .filter((c) => c.createdAt > since)
          .map((c) => ({
            id: c.id,
            body: c.body,
            url: `https://linear.app/x/issue/ADV-1#${c.id}`,
            createdAt: iso(c.createdAt),
            user: c.user && person(c.user),
            issue: { id: 'uuid-ADV-1' },
          }));
    const size = state.size ?? 50;
    const from = Number(variables.after ?? 0);
    return {
      body: {
        data: {
          viewer: person('sentinel'),
          teams: { nodes: variables.team === 'ADV' ? [{ id: 'team' }] : [] },
          page: {
            pageInfo: { hasNextPage: from + size < all.length, endCursor: String(from + size) },
            nodes: all.slice(from, from + size),
          },
        },
      },
    };
  };
}

describe('Linear source', () => {
  it('normalizes issues and comments, and sends only the app token', async () => {
    const at = START + MINUTE;
    const opened = { createdAt: at, updatedAt: at };
    const old = { createdAt: START - 90 * MINUTE, updatedAt: at };
    const server = await serve(
      linearApi({
        issues: [
          { identifier: 'ADV-1', ...opened, title: 'New', description: 'x'.repeat(9000) },
          { identifier: 'ADV-2', ...old },
          { identifier: 'ADV-3', ...old, assignee: 'Lucas', assignedAt: at },
          { identifier: 'ADV-4', ...old, assignee: 'Lucas' },
          { identifier: 'ADV-5', ...opened, description: 'ask @lucas about it' },
        ],
        comments: [
          { id: 'c1', body: 'hey @Lucas?', createdAt: at, user: 'ann' },
          { id: 'c2', body: 'https://linear.app/x/profiles/lucas see', createdAt: at, user: 'ann' },
          { id: 'c3', body: 'mail a@lucas.dev, or @lucasz', createdAt: at, user: 'ann' },
          { id: 'c4', body: '@lucas from us', createdAt: at, user: 'sentinel' },
          { id: 'c5', body: '@lucas from a bot', createdAt: at, user: null },
        ],
      })
    );
    const { events, monitor, advance } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: linear,
    });
    await advance(2 * MINUTE);
    expect(Object.fromEntries(events.map((e) => [e.externalId, e.kind]))).toEqual({
      'ADV-1': 'issue_opened',
      'ADV-2': 'issue_updated',
      'ADV-3': 'assigned',
      'ADV-4': 'issue_updated',
      'ADV-5': 'mention',
      c1: 'mention',
      c2: 'mention',
      c3: 'comment',
    });
    for (const event of events) factoryEventSchema.parse(event);
    expect(events.find((e) => e.externalId === 'ADV-3')).toMatchObject({
      id: `linear:ADV-3:assigned:history-${at}`,
      container: 'ADV',
      thread: 'uuid-ADV-3',
      actor: 'ann',
    });
    expect(new Set(server.calls.map((call) => call.auth))).toEqual(new Set(['Bearer lin-fixture']));
    expect(monitor.status().linear).toMatchObject({ enabled: true, error: null });
    expect(monitor.status().linear.lastOkAt).toBe(START + 2 * MINUTE);
  });

  it.each([
    ['a different GitHub login', { orgs: [], user: 'Lukce', sendAllowed: false }],
    ['no GitHub source', null],
  ])('sees mentions and assignments of `linear.user` with %s', async (_name, github) => {
    const at = START + MINUTE;
    const opened = { createdAt: at, updatedAt: at };
    const old = { createdAt: START - 90 * MINUTE, updatedAt: at };
    const server = await serve(
      linearApi({
        issues: [
          { identifier: 'ADV-1', ...opened, description: 'ask @Lucas K' },
          { identifier: 'ADV-2', ...opened, assignee: 'Lucas K' },
          { identifier: 'ADV-3', ...old, assignee: 'Lucas K', assignedAt: at },
          { identifier: 'ADV-4', ...opened, assignee: 'Lukce', description: 'ask @Lukce' },
        ],
        comments: [{ id: 'c1', body: 'hey @lucas k?', createdAt: at, user: 'ann' }],
      })
    );
    const { events, advance } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: {
        github,
        linear: { teams: ['ADV'], user: 'Lucas K', sendAllowed: false },
        slack: null,
      },
    });
    await advance(2 * MINUTE);
    expect(Object.fromEntries(events.map((e) => [e.externalId, e.kind]))).toEqual({
      'ADV-1': 'mention',
      'ADV-2': 'assigned',
      'ADV-3': 'assigned',
      'ADV-4': 'issue_opened',
      c1: 'mention',
    });
  });

  it('reads every page, collapses repeats and keeps its cursor across a restart', async () => {
    const clock = new ManualClock(START);
    const state = {
      size: 2,
      issues: [1, 2, 3, 4, 5].map((n) => ({
        identifier: `ADV-${n}`,
        createdAt: START + n * 1000,
        updatedAt: START + n * 1000,
      })),
      comments: [] as FakeComment[],
    };
    const server = await serve(linearApi(state));
    const first = await start({ url: server.url, clock, config: linear });
    await first.advance(2 * MINUTE);
    await first.advance(2 * MINUTE);
    expect(first.events).toHaveLength(5);
    await first.stop();

    // Written while the host was down.
    state.issues.push({ identifier: 'ADV-6', createdAt: clock.now(), updatedAt: clock.now() });
    server.calls.length = 0;
    await clock.advanceBy(60 * MINUTE);
    const second = await start({ url: server.url, clock });
    expect(second.events.map((e) => e.externalId)).toEqual(['ADV-6']);
    const query = server.calls.find((call) => call.body.includes('SentinelIssues'))!.body;
    const { variables } = JSON.parse(query) as { variables: { since: string } };
    expect(variables.since).toBe(iso(START + 5000 - MINUTE));
  });

  it('reports a mention once, however often and late the issue is edited', async () => {
    const at = START + MINUTE;
    const issue = {
      identifier: 'ADV-5',
      createdAt: at,
      updatedAt: at,
      description: 'ask @lucas',
    };
    const server = await serve(linearApi({ issues: [issue], comments: [] }));
    const run = await start({ url: server.url, clock: new ManualClock(START), config: linear });
    const kinds = () => run.events.map((e) => e.kind);
    await run.advance(2 * MINUTE);
    expect(kinds()).toEqual(['mention']);

    issue.updatedAt = at + 5 * MINUTE;
    await run.advance(6 * MINUTE);
    expect(kinds()).toEqual(['mention', 'issue_updated']);

    issue.updatedAt = at + 5.5 * MINUTE; // still inside the overlap
    await run.advance(2 * MINUTE);
    expect(kinds()).toEqual(['mention', 'issue_updated', 'issue_updated']);
    expect(new Set(run.events.map((e) => e.id)).size).toBe(3);
  });

  it('reports an assignment once when the issue is edited later, and a new one again', async () => {
    const at = START + MINUTE;
    const issue = {
      identifier: 'ADV-3',
      createdAt: at,
      updatedAt: at,
      assignee: undefined as string | undefined,
      assignedAt: undefined as number | undefined,
    };
    const server = await serve(linearApi({ issues: [issue], comments: [] }));
    const run = await start({ url: server.url, clock: new ManualClock(START), config: linear });
    const kinds = () => run.events.map((e) => e.kind);
    await run.advance(2 * MINUTE);
    expect(kinds()).toEqual(['issue_opened']);

    // Its creation is still inside the overlap: nothing else happened in the team.
    Object.assign(issue, { assignee: 'Lucas', assignedAt: at + 5 * MINUTE });
    issue.updatedAt = at + 5 * MINUTE;
    await run.advance(6 * MINUTE);
    expect(kinds()).toEqual(['issue_opened', 'assigned']);

    issue.updatedAt = at + 10 * MINUTE;
    await run.advance(6 * MINUTE);
    expect(kinds()).toEqual(['issue_opened', 'assigned', 'issue_updated']);

    issue.assignedAt = issue.updatedAt = at + 20 * MINUTE;
    await run.advance(10 * MINUTE);
    expect(kinds()).toEqual(['issue_opened', 'assigned', 'issue_updated', 'assigned']);
  });

  it('reports an assignment with no history entry once, after the issue was reported', async () => {
    const at = START + MINUTE;
    const issue: FakeIssue = { identifier: 'ADV-3', createdAt: at, updatedAt: at };
    const server = await serve(linearApi({ issues: [issue], comments: [] }));
    const run = await start({ url: server.url, clock: new ManualClock(START), config: linear });
    const assigned = () => run.events.filter((e) => e.kind === 'assigned');
    await run.advance(2 * MINUTE);
    expect(run.events.map((e) => e.kind)).toEqual(['issue_opened']);

    Object.assign(issue, { assignee: 'Lucas', updatedAt: at + 0.5 * MINUTE });
    await run.advance(2 * MINUTE);
    expect(assigned()).toMatchObject([{ id: `linear:ADV-3:assigned:${iso(at)}` }]);

    issue.updatedAt += MINUTE;
    await run.advance(2 * MINUTE);
    await run.advance(2 * MINUTE);
    expect(assigned()).toHaveLength(1);
  });

  // Linear can group nearby changes into one history entry, which keeps its first `createdAt`.
  it.each([
    ['whose id was already reported', { age: 90 * MINUTE, later: 0.5 * MINUTE, other: false }],
    ['the cursor has moved past', { age: 90 * MINUTE, later: 5 * MINUTE, other: true }],
    ['made when the issue was opened', { age: 0, later: 0.5 * MINUTE, other: false }],
  ])('reports an assignment grouped into an entry %s, once', async (_name, given) => {
    const at = START + MINUTE;
    const issue: FakeIssue = {
      identifier: 'ADV-3',
      createdAt: at - given.age,
      updatedAt: at,
    };
    const issues = [issue];
    const server = await serve(linearApi({ issues, comments: [] }));
    const run = await start({ url: server.url, clock: new ManualClock(START), config: linear });
    const assigned = () => run.events.filter((e) => e.kind === 'assigned');
    await run.advance(2 * MINUTE);
    expect(run.events).toHaveLength(1);
    expect(assigned()).toEqual([]);

    if (given.other) {
      const busy = at + 4 * MINUTE;
      issues.push({ identifier: 'ADV-9', createdAt: busy, updatedAt: busy });
      await run.advance(4 * MINUTE);
    }
    issue.updatedAt = at + given.later;
    Object.assign(issue, { assignee: 'Lucas', assignedAt: issue.updatedAt, groupedInto: at });
    await run.advance(2 * MINUTE);
    expect(assigned()).toMatchObject([{ externalId: 'ADV-3', occurredAt: at + given.later }]);

    // One more change grouped into the same entry is not another assignment.
    issue.updatedAt += MINUTE;
    await run.advance(2 * MINUTE);
    await run.advance(2 * MINUTE);
    expect(assigned()).toHaveLength(1);
  });

  it('does not repeat a mention after a month with nothing newer', async () => {
    const at = START + MINUTE;
    const issue = { identifier: 'ADV-5', createdAt: at, updatedAt: at, description: '@lucas' };
    const server = await serve(linearApi({ issues: [issue], comments: [] }));
    const run = await start({ url: server.url, clock: new ManualClock(START), config: linear });
    await run.advance(2 * MINUTE);
    // In steps: the manual clock caps one at 24.8 days.
    for (const days of [16, 16]) await run.advance(days * 24 * 60 * MINUTE);
    for (let i = 0; i < 2; i++) await run.advance(2 * MINUTE);
    expect(run.events.map((e) => e.kind)).toEqual(['mention']);
  });

  it('proposes a factory:ready issue once, by rule', async () => {
    const at = START + MINUTE;
    const issue = {
      identifier: 'ADV-12',
      createdAt: at,
      updatedAt: at,
      title: 'T'.repeat(200),
      description: 'Do it',
      labels: ['bug', 'factory:ready'],
    };
    const done = { ...issue, identifier: 'ADV-13', state: 'completed' };
    const state = { issues: [issue, done], comments: [] };
    const server = await serve(linearApi(state));
    const run = await start({ url: server.url, clock: new ManualClock(START), config: linear });
    await run.advance(2 * MINUTE);
    expect(run.proposals.list()).toEqual([
      proposalSchema.parse({
        id: 'linear-issue:ADV-12',
        eventId: `linear:ADV-12:${iso(at)}`,
        url: 'https://linear.app/x/issue/ADV-12',
        jobSource: { kind: 'linear-issue', externalId: 'ADV-12' },
        title: 'T'.repeat(120),
        body: 'Do it',
        state: 'open',
        createdAt: START,
      }),
    ]);

    run.proposals.settle('linear-issue:ADV-12', 'consumed');
    issue.updatedAt = START + 3 * MINUTE;
    await run.advance(2 * MINUTE);
    expect(run.events.filter((e) => e.externalId === 'ADV-12')).toHaveLength(2);
    expect(run.proposals.list()).toMatchObject([{ state: 'consumed' }]);
  });

  it('waits for the reset a rate limit names, without moving the cursor', async () => {
    const issue = { identifier: 'ADV-1', createdAt: START + 1000, updatedAt: START + 1000 };
    const api = linearApi({ issues: [issue], comments: [] });
    let limited = true;
    const server = await serve((request, body) =>
      limited
        ? {
            status: 400,
            headers: {
              'x-ratelimit-requests-remaining': '0',
              'x-ratelimit-requests-reset': String(START + 30 * MINUTE),
            },
            body: { errors: [{ message: 'slow', extensions: { code: 'RATELIMITED' } }] },
          }
        : api(request, body)
    );
    const clock = new ManualClock(START);
    const { monitor, events, advance } = await start({ url: server.url, clock, config: linear });
    expect(monitor.status().linear).toMatchObject({
      error: 'rate_limited',
      effectiveIntervalMs: 30 * MINUTE,
      lastOkAt: null,
    });
    limited = false;
    await clock.advanceBy(29 * MINUTE);
    expect(polls(server)).toBe(1);
    await advance(MINUTE);
    expect(events.map((e) => e.externalId)).toEqual(['ADV-1']);
    expect(monitor.status().linear).toMatchObject({
      error: null,
      effectiveIntervalMs: 2 * MINUTE,
    });
  });

  it.each([
    ['a revoked token', 401, { errors: [{ extensions: { code: 'AUTHENTICATION_ERROR' } }] }],
    [
      'a revoked token on HTTP 400',
      400,
      { errors: [{ extensions: { code: 'AUTHENTICATION_ERROR' } }] },
    ],
  ])('reports auth_expired for %s', async (_name, status, body) => {
    const server = await serve(() => ({ status, body }));
    const { monitor } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: linear,
    });
    expect(monitor.status().linear).toMatchObject({ error: 'auth_expired', lastOkAt: null });
  });

  it('reports a team the app cannot see, and still reads the others', async () => {
    const issue = { identifier: 'ADV-1', createdAt: START, updatedAt: START };
    const server = await serve(linearApi({ issues: [issue], comments: [] }));
    const { monitor, events } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: { ...linear, linear: { teams: ['NOPE', 'ADV'], sendAllowed: false } },
    });
    expect(monitor.status().linear.error).toBe('config');
    expect(events).toHaveLength(1);
  });

  it('is a config error with no token', async () => {
    const { monitor } = await start({
      url: 'http://127.0.0.1:1',
      clock: new ManualClock(START),
      config: linear,
      tokens: { linear: null },
    });
    expect(monitor.status().linear.error).toBe('config');
  });
});

interface FakeMessage {
  ts: string;
  user?: string;
  text?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
  latest_reply?: string;
}

/** Answers like Slack: history has thread parents only, newest first, after `oldest`. */
function slackApi(state: {
  dms: string[];
  history: Record<string, FakeMessage[]>;
  replies?: Record<string, FakeMessage[]>;
  size?: number;
}): Handler {
  return (request) => {
    const url = new URL(request.url!, 'http://fake');
    const oldest = Number(url.searchParams.get('oldest'));
    const page = (messages: FakeMessage[]) => {
      const all = messages
        .filter((m) => Number(m.ts) > oldest)
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      const from = Number(url.searchParams.get('cursor') ?? 0);
      const to = from + (state.size ?? 100);
      return {
        body: {
          ok: true,
          messages: all.slice(from, to),
          response_metadata: { next_cursor: to < all.length ? String(to) : '' },
        },
      };
    };
    switch (url.pathname) {
      case '/auth.test':
        return {
          body: { ok: true, url: 'https://acme.slack.com/', user_id: 'UBOT', bot_id: 'B1' },
        };
      case '/conversations.list':
        return { body: { ok: true, channels: state.dms.map((id) => ({ id })) } };
      case '/conversations.history': {
        const messages = state.history[url.searchParams.get('channel')!];
        return messages ? page(messages) : { body: { ok: false, error: 'channel_not_found' } };
      }
      default:
        return page(state.replies?.[url.searchParams.get('ts')!] ?? []);
    }
  };
}

describe('Slack source', () => {
  it('reads DMs and mentions, in and out of threads, and nothing else', async () => {
    const t = (seconds: number) => slackTs(START + seconds * 1000);
    const parent = slackTs(START - 3 * 24 * 60 * MINUTE);
    const server = await serve(
      slackApi({
        size: 2,
        dms: ['D1'],
        history: {
          D1: [
            { ts: t(1), user: 'UANN', text: 'hello' },
            { ts: t(2), user: 'UBOT', bot_id: 'B1', text: 'our reply' },
          ],
          C1: [
            { ts: t(3), user: 'UANN', text: 'hey <@ULUCAS>' },
            { ts: t(4), user: 'UANN', text: 'ask <@UBOT|sentinel>' },
            { ts: t(5), user: 'UANN', text: 'lunch? <@UOTHER>' },
            { ts: t(6), user: 'UANN', subtype: 'channel_join', text: '<@ULUCAS> joined' },
            { ts: t(7), bot_id: 'B2', text: '<@ULUCAS> build failed' },
            { ts: parent, user: 'UANN', text: 'old', thread_ts: parent, latest_reply: t(8) },
          ],
        },
        replies: {
          [parent]: [{ ts: t(8), user: 'UBOB', text: '<@ULUCAS> ping', thread_ts: parent }],
        },
      })
    );
    const { events, monitor, advance } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: slack,
    });
    await advance(2 * MINUTE);
    const digits = t(8).replace('.', '');
    expect(new Set(events.map((e) => `${e.kind} ${e.container} ${e.thread}`))).toEqual(
      new Set([`dm D1 ${t(1)}`, `mention C1 ${t(3)}`, `mention C1 ${t(4)}`, `mention C1 ${parent}`])
    );
    expect(events).toHaveLength(4);
    for (const event of events) factoryEventSchema.parse(event);
    expect(events.find((e) => e.thread === parent)).toMatchObject({
      id: `slack:C1:${t(8)}:${t(8)}`,
      actor: 'UBOB',
      url: `https://acme.slack.com/archives/C1/p${digits}?thread_ts=${parent}&cid=C1`,
      occurredAt: START + 8000,
    });
    expect(monitor.status().slack).toMatchObject({ enabled: true, error: null });
    expect(new Set(server.calls.map((call) => call.auth))).toEqual(new Set([`Bearer ${botToken}`]));
    expect(server.calls.some((call) => call.params.has('token'))).toBe(false);
  });

  it('reads every channel message when dmsAndMentionsOnly is off', async () => {
    const message = { ts: slackTs(START + 1000), user: 'UANN', text: 'lunch?' };
    const server = await serve(slackApi({ dms: [], history: { C1: [message] } }));
    const { events } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: { ...slack, slack: { ...slack.slack!, dmsAndMentionsOnly: false } },
    });
    expect(events).toMatchObject([{ kind: 'message', container: 'C1' }]);
  });

  it('starts a new channel at now, misses no first DM, and resumes after a restart', async () => {
    const clock = new ManualClock(START);
    const state = {
      dms: [] as string[],
      history: {
        C1: [{ ts: slackTs(START - 60 * MINUTE), user: 'UANN', text: '<@ULUCAS> long ago' }],
      } as Record<string, FakeMessage[]>,
    };
    const server = await serve(slackApi(state));
    const first = await start({ url: server.url, clock, config: slack });
    expect(first.events).toEqual([]);
    await first.stop();

    // While the host is down: a first ever DM, and a mention.
    state.dms.push('D9');
    state.history['D9'] = [{ ts: slackTs(START + MINUTE), user: 'UANN', text: 'first' }];
    state.history['C1']!.push({ ts: slackTs(START + MINUTE), user: 'UANN', text: '<@UBOT>' });
    await clock.advanceBy(60 * MINUTE);
    const second = await start({ url: server.url, clock });
    await second.advance(2 * MINUTE);
    expect(second.events.map((e) => e.kind)).toEqual(['dm', 'mention']);
  });

  it('honors Retry-After and shows the interval it leads to', async () => {
    let limited = true;
    const api = slackApi({ dms: [], history: { C1: [] } });
    const server = await serve((request, body) =>
      limited && request.url!.startsWith('/conversations.history')
        ? { status: 429, headers: { 'retry-after': '900' }, body: { ok: false } }
        : api(request, body)
    );
    const clock = new ManualClock(START);
    const { monitor, advance } = await start({ url: server.url, clock, config: slack });
    expect(monitor.status().slack).toMatchObject({
      error: 'rate_limited',
      effectiveIntervalMs: 15 * MINUTE,
    });
    limited = false;
    await clock.advanceBy(14 * MINUTE);
    expect(polls(server)).toBe(1);
    await advance(MINUTE);
    expect(monitor.status().slack).toMatchObject({
      error: null,
      effectiveIntervalMs: 2 * MINUTE,
    });
  });

  it('reports a revoked token as auth_expired and a wrong channel as config', async () => {
    const revoked = await serve(() => ({ body: { ok: false, error: 'token_revoked' } }));
    const a = await start({ url: revoked.url, clock: new ManualClock(START), config: slack });
    expect(a.monitor.status().slack.error).toBe('auth_expired');
    await a.stop();

    const mention = { ts: slackTs(START + 1000), user: 'UANN', text: '<@UBOT>' };
    const wrong = await serve(slackApi({ dms: [], history: { C1: [mention] } }));
    const b = await start({
      url: wrong.url,
      clock: new ManualClock(START),
      config: { ...slack, slack: { ...slack.slack!, channels: ['CNOPE', 'C1'] } },
    });
    expect(b.monitor.status().slack.error).toBe('config');
    expect(b.events).toHaveLength(1);
  });

  it('still reads channel mentions when the token lacks im:read', async () => {
    const mention = { ts: slackTs(START + 1000), user: 'UANN', text: '<@UBOT>' };
    const api = slackApi({ dms: ['D1'], history: { C1: [mention], D1: [mention] } });
    const server = await serve((request, body) =>
      request.url!.startsWith('/conversations.list')
        ? { body: { ok: false, error: 'missing_scope', needed: 'im:read' } }
        : api(request, body)
    );
    const { monitor, events } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: slack,
    });
    expect(events).toMatchObject([{ kind: 'mention', container: 'C1' }]);
    expect(monitor.status().slack).toMatchObject({ error: 'config', lastOkAt: null });
  });

  it('is disabled, not failing, without a token, and never sends a user token', async () => {
    const server = await serve(slackApi({ dms: [], history: {} }));
    const none = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: slack,
      tokens: { slack: null },
    });
    expect(none.monitor.status().slack).toMatchObject({ enabled: false, error: null });
    await none.stop();

    const user = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: slack,
      tokens: { slack: ['xoxp', 'fixture'].join('-') },
    });
    expect(user.monitor.status().slack.error).toBe('config');
    expect(server.calls).toEqual([]);
  });

  it('polls nothing while the host is paused', async () => {
    const server = await serve(slackApi({ dms: [], history: { C1: [] } }));
    const { heartbeat, monitor, advance } = await start({
      url: server.url,
      clock: new ManualClock(START),
      config: slack,
    });
    heartbeat.pause('d1', 'test');
    const before = polls(server);
    await advance(10 * MINUTE);
    expect(polls(server)).toBe(before);
    expect(monitor.status().slack.paused).toBe(true);
    heartbeat.resume('d1');
    await advance(2 * MINUTE);
    expect(polls(server)).toBeGreaterThan(before);
  });
});

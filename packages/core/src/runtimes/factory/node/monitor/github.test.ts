import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@emdash/shared';
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryEvent } from '../../api/events';
import { createInMemoryEscalations } from '../../api/fakes/escalations';
import {
  createFakeAuditLog,
  createFakeSecretStore,
  createFakeTriageModel,
} from '../../api/fakes/ports';
import {
  createInMemoryFleet,
  createInMemoryHeartbeat,
  createInMemoryProposals,
} from '../../api/fakes/services';
import type { FleetRow } from '../../api/fleet';
import type { GitHubAppTokenMinter } from '../../api/ports';
import { startFakeGitHub } from './fake-github';
import { SEARCH_QUERY } from './github-events';
import { createMonitor } from './index';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const REPO = 'acme/widgets';
const EVENTS = `/repos/${REPO}/events`;
const CHECKS = `/repos/${REPO}/commits/main/check-runs`;
const iso = (ms: number) => new Date(ms).toISOString().replace('.000', '');

let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let dir: string;
let clock: ManualClock;
let cleanup: Array<() => unknown>;

beforeEach(async () => {
  github = await startFakeGitHub();
  dir = await mkdtemp(join(tmpdir(), 'nbm-'));
  clock = createManualClock(T0);
  cleanup = [];
  selectRepos(REPO);
  github.reply(EVENTS, { body: [] });
  github.reply(CHECKS, { body: { check_runs: [] } });
  github.reply('/graphql', { body: found({}) });
});
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  await github.close();
  await rm(dir, { recursive: true, force: true });
});

const selectRepos = (...names: string[]) =>
  github.reply('/installation/repositories', {
    body: { repositories: names.map((full_name) => ({ full_name, default_branch: 'main' })) },
  });

const found = (results: Record<string, { nodes: unknown[]; more?: boolean }>) => {
  const page = (key: string) => ({
    nodes: results[key]?.nodes ?? [],
    pageInfo: { hasNextPage: results[key]?.more ?? false },
  });
  return {
    data: {
      issues: page('issues'),
      prs: page('prs'),
      reviews: page('reviews'),
      stale: page('stale'),
    },
  };
};
const searchItem = (type: 'Issue' | 'PullRequest', number: number, extra: object = {}) => ({
  __typename: type,
  number,
  title: `Title ${number}`,
  body: '',
  url: `https://github.com/${REPO}/${type === 'Issue' ? 'issues' : 'pull'}/${number}`,
  createdAt: iso(T0 - 90 * MINUTE),
  updatedAt: iso(T0 + 1000),
  author: { login: 'ana' },
  repository: { nameWithOwner: REPO },
  comments: { nodes: [] },
  timelineItems: { nodes: [] },
  ...extra,
});
const commentEvent = (id: number, body: string, at: number, issue: object = {}) => ({
  id: String(id),
  type: 'IssueCommentEvent',
  actor: { login: 'ana' },
  repo: { name: REPO },
  created_at: iso(at),
  payload: {
    action: 'created',
    issue: {
      number: 5,
      title: 'Broken lid',
      body: '',
      html_url: 'https://x.test/5',
      created_at: iso(T0 - 90 * MINUTE),
      ...issue,
    },
    comment: { id, body, html_url: `https://x.test/c${id}`, created_at: iso(at) },
  },
});
/** The feed's minimal pull request: no title, author or html_url. */
const prEvent = (id: number, number: number, at: number) => ({
  id: String(id),
  type: 'PullRequestEvent',
  actor: { login: 'nb-bot' },
  repo: { name: REPO },
  created_at: iso(at),
  payload: { action: 'opened', number, pull_request: { number, head: { ref: 'factory/j1' } } },
});

async function start({
  config = { orgs: ['acme'], user: 'lucas' as string | null },
  minter,
}: { config?: { orgs: string[]; user: string | null }; minter?: GitHubAppTokenMinter } = {}) {
  const mint = vi.fn<GitHubAppTokenMinter['mint']>(
    minter?.mint ?? (async () => ok({ token: 'fixture', expiresAt: clock.now() + 60 * MINUTE }))
  );
  const base = { clock, config: { stateDir: dir }, audit: createFakeAuditLog() };
  const escalations = createInMemoryEscalations({ ...base, onDigest: () => {} });
  const fleet = createInMemoryFleet({ ...base, escalations });
  const heartbeat = createInMemoryHeartbeat(base);
  const schedule = vi.spyOn(clock, 'schedule');
  const monitor = createMonitor(
    {
      ...base,
      heartbeat,
      escalations,
      fleet,
      secrets: createFakeSecretStore(),
      proposals: createInMemoryProposals(),
      triage: createFakeTriageModel(),
      tokenMinter: { mint },
    },
    { fetch: github.fetch }
  );
  const events: FactoryEvent[] = [];
  const unsubscribe = monitor.onEvent((event) => void events.push(event));
  let disposed = false;
  const dispose = async () => {
    if (!disposed) await monitor.dispose();
    disposed = true;
  };
  cleanup.push(dispose);
  /** Advances and waits for the round this starts: the poller schedules again when it ends. */
  const round = async (ms = 0) => {
    const before = schedule.mock.calls.length;
    await clock.advanceBy(ms);
    await vi.waitFor(() => expect(schedule.mock.calls.length).toBeGreaterThan(before));
  };
  const configure = async () => {
    monitor.configure({
      github: { ...config, sendAllowed: false },
      linear: null,
      slack: null,
    });
    await round();
  };
  const publishPr = (number: number) =>
    fleet.publish('mac', {
      idleMs: 0,
      rows: [
        {
          id: `t${number}`,
          name: 'job',
          activity: '',
          group: 'done',
          signal: 'live',
          sinceMs: 0,
          signals: { job: null, agent: null, landing: null, stall: null },
          pr: { number, url: `https://github.com/${REPO}/pull/${number}`, ci: 'none' },
          diff: null,
          tier: null,
          escalationIds: [],
          sourceDeviceId: 'mac',
          receivedAt: null,
        } satisfies FleetRow,
      ],
    } as unknown as Parameters<typeof fleet.publish>[1]);
  const status = () => monitor.status().github;
  return {
    monitor,
    mint,
    events,
    round,
    configure,
    publishPr,
    status,
    heartbeat,
    dispose,
    unsubscribe,
  };
}

describe('GitHub source', () => {
  it('polls nothing until it is configured', async () => {
    const m = await start();
    await clock.advanceBy(10 * MINUTE);
    expect(github.requests).toEqual([]);
    expect(m.status().enabled).toBe(false);
  });

  it('reads with a read-only token and never asks for notifications', async () => {
    const m = await start();
    await m.configure();
    for (let i = 0; i < 4; i++) await m.round(MINUTE);
    expect(m.status()).toMatchObject({ enabled: true, error: null, lastOkAt: clock.now() });
    expect(m.mint).toHaveBeenCalledWith('acme/*', {
      metadata: 'read',
      issues: 'read',
      pull_requests: 'read',
      checks: 'read',
    });
    expect(github.requests.every((r) => r.headers.authorization === 'Bearer fixture')).toBe(true);
    expect(github.paths().filter((path) => path.includes('notifications'))).toEqual([]);
    expect(github.requests.filter((r) => r.method !== 'GET').map((r) => r.path)).toEqual(
      Array(github.count('/graphql')).fill('/graphql')
    );
    // Events every minute, the search every other one, the repo list hourly.
    expect(github.count(EVENTS)).toBe(5);
    expect(github.count('/graphql')).toBe(3);
    expect(github.count('/installation/repositories')).toBe(1);
  });

  it('searches open items the user is involved in, and review requests', async () => {
    const m = await start();
    await m.configure();
    const { variables } = JSON.parse(github.requests.find((r) => r.path === '/graphql')!.body);
    const tail = `updated:>=${iso(T0)} sort:updated-asc`;
    expect(variables).toEqual({
      issues: `is:issue org:acme is:open involves:lucas ${tail}`,
      prs: `is:pr org:acme is:open involves:lucas ${tail}`,
      reviews: `is:pr org:acme is:open review-requested:lucas ${tail}`,
      stale: `org:acme is:pr is:open involves:lucas updated:<=${iso(T0 - 48 * 60 * MINUTE)} sort:updated-desc`,
    });
  });

  it('reports a PR once when it has been quiet for 48 hours, unless it was so at the start', async () => {
    const m = await start();
    await m.configure();
    const quiet = (number: number, updatedAt: number) => ({
      number,
      title: `Title ${number}`,
      url: `https://github.com/${REPO}/pull/${number}`,
      updatedAt: iso(updatedAt),
      repository: { nameWithOwner: REPO },
    });
    const since = T0 - 48 * 60 * MINUTE;
    github.reply('/graphql', {
      body: found({ stale: { nodes: [quiet(7, since + MINUTE), quiet(8, since - MINUTE)] } }),
    });
    await m.round(2 * MINUTE);
    await m.round(2 * MINUTE);
    expect(m.events).toMatchObject([
      { kind: 'pr_stale', thread: '7', actor: null, occurredAt: T0 + MINUTE },
    ]);
  });

  it('marks a bot the way the events feed does', async () => {
    const m = await start();
    await m.configure();
    const issue = searchItem('Issue', 8, {
      body: 'hello @lucas',
      createdAt: iso(T0 + 1000),
      author: { __typename: 'Bot', login: 'dependabot' },
    });
    github.reply('/graphql', { body: found({ issues: { nodes: [issue] } }) });
    await m.round(MINUTE);
    await m.round(MINUTE);
    expect(m.events).toMatchObject([{ kind: 'mention', actor: 'dependabot[bot]' }]);
  });

  it('asks only pull requests for review requests, or GitHub refuses the whole query', () => {
    // `IssueTimelineItems` has no `ReviewRequestedEvent`: a fragment that can never match is an error.
    const [, ...results] = SEARCH_QUERY.split('... on Issue {');
    expect(results).toHaveLength(3);
    for (const result of results) {
      const [issue, pr] = result.split('... on PullRequest {');
      expect(issue).toContain('... on AssignedEvent');
      expect(issue).not.toContain('ReviewRequestedEvent');
      expect(pr).toContain('... on AssignedEvent');
      expect(pr).toContain('... on ReviewRequestedEvent');
    }
  });

  it('normalizes review requests, assignments and mentions from the search', async () => {
    const m = await start();
    await m.configure();
    const at = T0 + 30_000;
    const requested = (login: string, when: number) => ({
      __typename: 'ReviewRequestedEvent',
      createdAt: iso(when),
      actor: { login: 'ana' },
      requestedReviewer: { __typename: 'User', login },
    });
    const pr = searchItem('PullRequest', 7, {
      reviews: { nodes: [] },
      timelineItems: { nodes: [requested('Lucas', at), requested('bo', at + 1000)] },
    });
    const issue = searchItem('Issue', 8, {
      comments: {
        nodes: [
          {
            fullDatabaseId: '91',
            body: 'cc @lucas please',
            url: 'https://x.test/91',
            createdAt: iso(at),
            author: { login: 'bo' },
          },
          {
            fullDatabaseId: '92',
            body: 'an old @lucas, before the monitor started',
            url: null,
            createdAt: iso(T0 - MINUTE),
            author: { login: 'bo' },
          },
        ],
      },
      timelineItems: {
        nodes: [
          {
            __typename: 'AssignedEvent',
            createdAt: iso(at),
            actor: { login: 'ana' },
            assignee: { login: 'lucas' },
          },
        ],
      },
    });
    github.reply('/graphql', {
      body: found({ issues: { nodes: [issue] }, prs: { nodes: [pr] }, reviews: { nodes: [pr] } }),
    });
    await m.round(MINUTE);
    await m.round(MINUTE);
    expect(m.events).toEqual([
      {
        id: `github:review_requested:${REPO}#7:${at}`,
        source: 'github',
        kind: 'review_requested',
        externalId: `review_requested:${REPO}#7`,
        url: `https://github.com/${REPO}/pull/7`,
        actor: 'ana',
        container: REPO,
        thread: '7',
        untrustedText: 'Title 7',
        occurredAt: at,
      },
      expect.objectContaining({
        kind: 'mention',
        externalId: 'mention:comment:91',
        thread: '8',
        actor: 'bo',
        untrustedText: 'Title 8\n\ncc @lucas please',
      }),
      expect.objectContaining({ kind: 'assigned', externalId: `assigned:${REPO}#8` }),
    ]);
  });

  it('collapses a comment seen by both the search and the events feed', async () => {
    const m = await start();
    await m.configure();
    const at = T0 + 1000;
    const comment = { fullDatabaseId: '91', body: 'hi @lucas', url: null, createdAt: iso(at) };
    const item = searchItem('Issue', 5, { comments: { nodes: [{ ...comment, author: null }] } });
    github.reply('/graphql', { body: found({ issues: { nodes: [item] } }) });
    github.reply(EVENTS, { body: [commentEvent(91, 'hi @lucas', at)] });
    for (let i = 0; i < 4; i++) await m.round(MINUTE);
    expect(m.events.map((e) => [e.kind, e.thread])).toEqual([['mention', '5']]);
  });

  it('keeps going from where a cut search page ended', async () => {
    const m = await start();
    await m.configure();
    const last = T0 + 45_000;
    const item = searchItem('Issue', 5, { updatedAt: iso(last) });
    github.reply('/graphql', { body: found({ issues: { nodes: [item], more: true } }) });
    for (let i = 0; i < 4; i++) await m.round(MINUTE);
    const bodies = github.requests.filter((r) => r.path === '/graphql').map((r) => r.body);
    expect(JSON.parse(bodies.at(-1)!).variables.issues).toContain(`updated:>=${iso(last)}`);
  });

  it('uses 304s, and keeps its cursor and seen events across a restart', async () => {
    const m = await start();
    await m.configure();
    const events = [commentEvent(2, 'second', T0 + 2000), commentEvent(1, 'first', T0 + 1000)];
    github.reply(EVENTS, { body: events }, '"v1"');
    await m.round(MINUTE);
    await m.round(MINUTE);
    expect(m.events.map((e) => e.untrustedText)).toEqual([
      'Broken lid\n\nfirst',
      'Broken lid\n\nsecond',
    ]);
    const sent = () => github.requests.filter((r) => r.path.startsWith(EVENTS)).at(-1)!.headers;
    expect(sent()['if-none-match']).toBe('"v1"');
    expect(m.status().error).toBeNull();
    await m.dispose();

    const again = await start(); // no configure: the config is stored too
    await again.round();
    expect(sent()['if-none-match']).toBe('"v1"');
    github.reply(EVENTS, { body: [commentEvent(3, 'third', T0 + 3000), ...events] }, '"v2"');
    await again.round(MINUTE);
    expect(again.events.map((e) => e.untrustedText)).toEqual(['Broken lid\n\nthird']);
  });

  it('starts at now, and again at now after being turned off', async () => {
    github.reply(EVENTS, { body: [commentEvent(1, 'old', T0 - 1000)] });
    const m = await start();
    await m.configure();
    m.monitor.configure({ github: null, linear: null, slack: null });
    expect(m.status().enabled).toBe(false);
    await clock.advanceBy(60 * MINUTE);
    github.reply(EVENTS, { body: [commentEvent(2, 'while off', T0 + 30 * MINUTE)] });
    await m.configure();
    expect(m.events).toEqual([]);
  });

  it('reads further pages after a gap', async () => {
    const m = await start();
    await m.configure();
    const page = (from: number) =>
      Array.from({ length: 100 }, (_, i) => commentEvent(from - i, 'x', T0 + (from - i) * 1000));
    github.reply(EVENTS, (r) => ({
      body: r.path.endsWith('page=2') ? page(150).slice(0, 50) : page(250),
    }));
    await m.round(10 * MINUTE);
    expect(m.events).toHaveLength(150);
  });

  it('reports a red default branch once per commit', async () => {
    const m = await start();
    await m.configure();
    const run = (name: string, conclusion: string, sha = 'abc', at = T0 + 1000) => ({
      name,
      head_sha: sha,
      conclusion,
      completed_at: iso(at),
      html_url: `https://x.test/${name}`,
    });
    const runs = (...check_runs: object[]) => github.reply(CHECKS, { body: { check_runs } });
    runs(run('test', 'failure'), run('lint', 'success'));
    await m.round(MINUTE);
    runs(run('build', 'timed_out', 'abc', T0 + 500), run('test', 'failure'));
    await m.round(MINUTE);
    expect(m.events).toEqual([
      expect.objectContaining({
        kind: 'ci_failed',
        container: REPO,
        thread: null,
        untrustedText: 'main: test',
      }),
    ]);
    runs(run('test', 'failure', 'def', T0 + 2 * MINUTE));
    await m.round(MINUTE);
    expect(m.events).toHaveLength(2);
  });

  describe('limits', () => {
    it('obeys X-Poll-Interval and reports it', async () => {
      github.reply(EVENTS, { body: [], headers: { 'x-poll-interval': '180' } });
      const m = await start();
      await m.configure();
      expect(m.status().effectiveIntervalMs).toBe(180_000);
      const before = github.requests.length;
      await clock.advanceBy(179_000);
      expect(github.requests).toHaveLength(before);
      await m.round(1000);
      expect(github.requests.length).toBeGreaterThan(before);
    });

    it.each([
      ['Retry-After', 429, { 'retry-after': '600' }, {}, 600_000],
      [
        'a spent limit',
        403,
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(T0 / 1000 + 1800) },
        {},
        1_800_000,
      ],
      ['a bare secondary limit', 403, {}, { message: 'secondary rate limit' }, 60_000],
    ])('backs off on %s', async (_label, status, headers, body, wait) => {
      github.reply(EVENTS, { status, headers: headers as Record<string, string>, body });
      const m = await start();
      await m.configure();
      expect(m.status()).toMatchObject({ error: 'rate_limited', effectiveIntervalMs: wait });
      const before = github.requests.length;
      expect(github.count(CHECKS)).toBe(0); // nothing more in this round either
      await clock.advanceBy(wait - 1);
      expect(github.requests).toHaveLength(before);
      github.reply(EVENTS, { body: [] });
      await m.round(1);
      expect(m.status()).toMatchObject({ error: null, effectiveIntervalMs: MINUTE });
    });

    it('waits longer each time when GitHub does not say how long', async () => {
      github.reply(EVENTS, { status: 429 });
      const m = await start();
      await m.configure();
      await m.round(MINUTE);
      expect(m.status().effectiveIntervalMs).toBe(2 * MINUTE);
      await m.round(2 * MINUTE);
      expect(m.status().effectiveIntervalMs).toBe(4 * MINUTE);
    });

    it('stops before the request that would exceed the limit', async () => {
      const reset = String(T0 / 1000 + 600);
      const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset };
      github.reply(EVENTS, { body: [], headers });
      const m = await start();
      await m.configure();
      expect(github.count(CHECKS)).toBe(0);
      expect(m.status().effectiveIntervalMs).toBe(600_000);
    });

    it('treats a GraphQL RATE_LIMITED error as a rate limit', async () => {
      github.reply('/graphql', { body: { data: null, errors: [{ type: 'RATE_LIMITED' }] } });
      const m = await start();
      await m.configure();
      expect(m.status().error).toBe('rate_limited');
    });
  });

  describe('failures', () => {
    it('reports a revoked token and recovers', async () => {
      const m = await start();
      await m.configure();
      for (const path of ['/graphql', EVENTS]) github.reply(path, { status: 401 });
      await m.round(MINUTE);
      await m.round(MINUTE);
      expect(m.status()).toMatchObject({ error: 'auth_expired', lastOkAt: T0 });
      github.reply('/graphql', { body: found({}) });
      github.reply(EVENTS, { body: [] });
      await m.round(MINUTE);
      expect(m.status()).toMatchObject({ error: null, lastOkAt: clock.now() });
    });

    it.each([
      ['auth', 'auth_expired'],
      ['network', 'network'],
    ] as const)('maps a mint failure %s to %s', async (error, expected) => {
      const m = await start({ minter: { mint: async () => err(error) } });
      await m.configure();
      expect(m.status()).toMatchObject({ error: expected, lastOkAt: null });
      expect(github.requests).toEqual([]);
    });

    it('still polls the other repos when one is gone, and lists the repos again', async () => {
      selectRepos('acme/gone', REPO);
      const m = await start();
      github.reply(EVENTS, { body: [commentEvent(1, 'hello', T0)] });
      await m.configure();
      expect(m.status().error).toBe('config');
      expect(m.events).toHaveLength(1);
      selectRepos(REPO);
      await m.round(MINUTE);
      expect(m.status().error).toBeNull();
    });

    it('skips a payload it cannot read', async () => {
      const m = await start();
      const broken = { id: '1', type: 'IssueCommentEvent', created_at: iso(T0), payload: null };
      github.reply(EVENTS, { body: [commentEvent(2, 'fine', T0), broken, null] });
      await m.configure();
      expect(m.events).toHaveLength(1);
      expect(m.status().error).toBeNull();
    });

    it('reports an org or user that is not a login without using it', async () => {
      const m = await start({ config: { orgs: ['acme is:public'], user: 'lucas' } });
      await m.configure();
      expect(m.status().error).toBe('config');
      expect(m.mint).not.toHaveBeenCalled();
    });

    it('delivers an event again when a listener failed to store it', async () => {
      const m = await start();
      await m.configure();
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      cleanup.push(() => stderr.mockRestore());
      const stop = m.monitor.onEvent(() => {
        throw new Error('disk full');
      });
      github.reply(EVENTS, { body: [commentEvent(1, 'keep me', T0 + 1000)] }, '"v1"');
      await m.round(MINUTE);
      expect(m.status().error).toBe('network');
      stop();
      m.events.length = 0;
      await m.round(MINUTE);
      expect(m.events).toHaveLength(1);
      await m.round(MINUTE);
      expect(m.events).toHaveLength(1);
    });
  });

  it('asks nothing while the factory is paused', async () => {
    const m = await start();
    await m.configure();
    const before = github.requests.length;
    m.heartbeat.pause('mac', 'test');
    await m.round(MINUTE);
    expect(m.status().paused).toBe(true);
    expect(github.requests).toHaveLength(before);
    m.heartbeat.resume('mac');
    await m.round(MINUTE);
    expect(github.requests.length).toBeGreaterThan(before);
  });

  describe('factory PRs', () => {
    const pull = (author: string, head: string | null) => ({
      body: {
        user: { login: author },
        head: { ref: 'factory/j1', repo: head && { full_name: head } },
        base: { repo: { full_name: REPO } },
      },
    });

    async function eventsFor(author: string, head: string | null, published: boolean) {
      const m = await start();
      await m.configure();
      if (published) m.publishPr(12);
      github.reply(`/repos/${REPO}/pulls/12`, pull(author, head));
      const comment = commentEvent(2, 'nice', T0 + 2000, { number: 12, pull_request: {} });
      github.reply(EVENTS, { body: [comment, prEvent(1, 12, T0 + 1000)] });
      await m.round(MINUTE);
      return m;
    }

    it('drops events on a PR nb-bot opened in the same repo and the desktop published', async () => {
      const m = await eventsFor('nb-bot', REPO, true);
      expect(m.events).toEqual([]);
      expect(m.status().error).toBeNull();
      expect(github.count(`/repos/${REPO}/pulls/12`)).toBe(1);
    });

    it.each([
      ['from a fork', 'nb-bot', 'mallory/widgets', true],
      ['from a deleted fork', 'nb-bot', null, true],
      ['by another author', 'mallory', REPO, true],
      ['the desktop never published', 'nb-bot', REPO, false],
    ])('keeps events on a factory/* branch PR %s', async (_label, author, head, published) => {
      const m = await eventsFor(author, head, published);
      expect(m.events.map((e) => e.kind)).toEqual(['pr_opened', 'comment']);
    });

    it('still knows the PR after a restart, before the desktop publishes again', async () => {
      const m = await eventsFor('nb-bot', REPO, true);
      await m.dispose();
      const again = await start();
      const late = commentEvent(3, 'late', T0 + 3000, { number: 12, pull_request: {} });
      github.reply(EVENTS, { body: [late] });
      await again.round();
      expect(again.events).toEqual([]);
    });
  });
});

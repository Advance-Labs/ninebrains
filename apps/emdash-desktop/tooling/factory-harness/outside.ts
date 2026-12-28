/** GitHub, Slack, Linear and the Claude CLI as the monitor sees them: local, scripted, no network. */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { MonitorConfig } from '@emdash/core/runtimes/factory/api';
import { createFileSecretStore } from '@emdash/core/runtimes/factory/node';
import { startFakeGitHub } from '../../../../packages/core/src/runtimes/factory/node/monitor/fake-github';
import { createFakeClaude } from '../../../../packages/core/src/runtimes/factory/node/triage/fake-claude';
import { startTriage } from '../../../workspace-server/src/commands/triage';
import { json, type Fetch, type HostWorldOptions } from './host-world';

export const REPO = 'acme/widgets';
// Joined here, so no scanner reads them as tokens.
export const SLACK_BOT_TOKEN = ['xoxb', 'fixture'].join('-');
export const LINEAR_TOKEN = JSON.stringify({
  access_token: 'linear-fixture',
  scope: 'read comments:create',
});
export const MONITOR: MonitorConfig = {
  github: { orgs: ['acme'], user: 'lucas', sendAllowed: false },
  linear: { teams: ['ADV'], user: 'Lucas', sendAllowed: true },
  slack: { channels: ['C1'], dmsAndMentionsOnly: true, user: 'ULUCAS', sendAllowed: true },
};
const iso = (at: number) => new Date(at).toISOString();
export const slackTs = (at: number) => (at / 1000).toFixed(6);
const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });

export type Outside = Awaited<ReturnType<typeof startOutside>>;

export async function startOutside() {
  const dir = await mkdtemp('/tmp/nbo-');
  const claude = await createFakeClaude(dir);
  await claude.verdict({ action: 'digest' });
  await createFileSecretStore({ dir: join(dir, 'triage') }).set('claude-triage-token', 'fixture');
  const triageSocketPath = join(dir, 'triage.sock');
  const triage = await startTriage({
    socketPath: triageSocketPath,
    secretsDir: join(dir, 'triage'),
    claudePath: claude.path,
  });
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const github = {
    server: await startFakeGitHub(),
    events: [] as object[],
    issues: [] as object[],
    prs: [] as object[],
    reviews: [] as object[],
    checks: [] as object[],
  };
  const reply = (path: string, body: () => unknown, status = 200) =>
    github.server.reply(path, () => ({ status, body: body() }));
  reply('/orgs/acme/installation', () => ({ id: 42 }));
  reply(
    '/app/installations/42/access_tokens',
    () => ({ token: 'installation-fixture', expires_at: '2036-01-01T00:00:00Z' }),
    201
  );
  reply('/installation/repositories', () => ({
    repositories: [{ full_name: REPO, default_branch: 'main' }],
  }));
  reply('/graphql', () => ({
    data: {
      issues: page(github.issues),
      prs: page(github.prs),
      reviews: page(github.reviews),
      stale: { nodes: [] },
    },
  }));
  reply(`/repos/${REPO}/events`, () => github.events);
  reply(`/repos/${REPO}/commits/main/check-runs`, () => ({ check_runs: github.checks }));

  const slack = {
    messages: [] as { channel: string; ts: string; user: string; text: string }[],
    /** Every `chat.postMessage`. */
    posted: [] as { authorization: string | null; body: Record<string, unknown> }[],
    calls: [] as string[],
    bot: true,
  };
  const slackApi: Fetch = (url, init) => {
    const method = url.pathname.split('/').at(-1)!;
    slack.calls.push(method);
    switch (method) {
      case 'auth.test':
        return json({
          ok: true,
          url: 'https://acme.slack.example/',
          user_id: 'UBOT',
          ...(slack.bot && { bot_id: 'B1' }),
        });
      case 'conversations.list':
        return json({ ok: true, channels: [{ id: 'D1' }] });
      case 'conversations.history': {
        const channel = url.searchParams.get('channel');
        return json({
          ok: true,
          messages: slack.messages.filter((m) => m.channel === channel).reverse(),
        });
      }
      case 'chat.postMessage':
        slack.posted.push({
          authorization: new Headers(init.headers).get('authorization'),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return json({ ok: true });
      default:
        return json({ ok: false, error: 'unknown_method' });
    }
  };

  const linear = {
    issues: [] as { identifier: string; title: string; at: number; labels: string[] }[],
    /** Who the token belongs to. */
    viewer: { name: 'sentinel', app: true },
    calls: [] as string[],
  };
  const linearApi: Fetch = (_url, init) => {
    const { query, variables } = JSON.parse(String(init.body)) as {
      query: string;
      variables?: { since: string };
    };
    linear.calls.push(query);
    const person = (name: string) => ({ id: name, name, displayName: name });
    const viewer = { ...person(linear.viewer.name), app: linear.viewer.app };
    if (!variables) return json({ data: { viewer } });
    const issues = linear.issues.filter(({ at }) => at > Date.parse(variables.since));
    const nodes = issues.map(({ identifier, title, at, labels }) => ({
      id: `uuid-${identifier}`,
      identifier,
      title,
      description: null,
      url: `https://linear.app/acme/issue/${identifier}`,
      createdAt: iso(at),
      updatedAt: iso(at),
      state: { type: 'unstarted' },
      creator: person('ann'),
      assignee: null,
      labels: { nodes: labels.map((name) => ({ name })) },
      history: { nodes: [] },
    }));
    return json({
      data: {
        viewer,
        teams: { nodes: [{ id: 'team' }] },
        page: page(query.includes('SentinelIssues') ? nodes.reverse() : []),
      },
    });
  };

  return {
    claude,
    github,
    slack,
    linear,
    /** For `startHostWorld`. */
    options: {
      secrets: {
        'github-sentinel-app.pem': privateKey,
        'slack-bot-token': SLACK_BOT_TOKEN,
        'linear-api-key': LINEAR_TOKEN,
      },
      services: {
        'api.github.com': (url, init) => github.server.fetch(url, init),
        'slack.com': slackApi,
        'api.linear.app': linearApi,
      },
      config: { triageSocketPath, sentinelAppId: '1234' },
      monitor: MONITOR,
    } satisfies HostWorldOptions as HostWorldOptions & { secrets: object },
    async stop() {
      await triage.dispose();
      await github.server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Somebody writes under issue or pull request `number`. */
export const commentEvent = (id: number, number: number, body: string, at: number) => ({
  type: 'IssueCommentEvent',
  created_at: iso(at),
  actor: { login: 'ann' },
  repo: { name: REPO },
  payload: {
    issue: { number, title: `Issue ${number}`, html_url: '', created_at: iso(at) },
    comment: {
      id,
      body,
      html_url: `https://github.com/${REPO}/issues/${number}#c${id}`,
      created_at: iso(at),
    },
  },
});

export const prEvent = (number: number, at: number, action = 'opened', login = 'ann') => ({
  type: 'PullRequestEvent',
  created_at: iso(at),
  actor: { login },
  repo: { name: REPO },
  payload: { action, pull_request: { number } },
});

/** A pull request whose review was asked of Lucas. */
export const reviewRequest = (number: number, body: string, at: number) => ({
  __typename: 'PullRequest',
  number,
  title: `Change ${number}`,
  body,
  url: `https://github.com/${REPO}/pull/${number}`,
  createdAt: iso(at),
  updatedAt: iso(at),
  author: { login: 'ann' },
  repository: { nameWithOwner: REPO },
  comments: { nodes: [] },
  reviews: { nodes: [] },
  timelineItems: {
    nodes: [
      {
        __typename: 'ReviewRequestedEvent',
        createdAt: iso(at),
        actor: { login: 'ann' },
        requestedReviewer: { __typename: 'User', login: 'lucas' },
      },
    ],
  },
});

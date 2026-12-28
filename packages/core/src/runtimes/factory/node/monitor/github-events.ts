/**
 * GitHub payloads to `FactoryEvent`s. Pure. The search and the repo events feed describe the same
 * comment, so both build its id from the comment's own id and creation time and collapse into one.
 */
import { z } from 'zod';
import { factoryEventSchema, type FactoryEvent } from '../../api/events';

/** `pr` is set when the event is about a pull request, for the factory-PR check. */
export interface GitHubEvent {
  event: FactoryEvent;
  pr: number | null;
}

interface Draft {
  kind: FactoryEvent['kind'];
  /** What happened, unique within GitHub. */
  ref: string;
  repo: string;
  number: number | null;
  isPr: boolean;
  /** ISO time. */
  at: string;
  url: string | null | undefined;
  actor: string | null | undefined;
  text: Array<string | null | undefined>;
}

function build(draft: Draft): GitHubEvent[] {
  const occurredAt = Date.parse(draft.at);
  const event = factoryEventSchema.safeParse({
    id: `github:${draft.ref}:${occurredAt}`,
    source: 'github',
    kind: draft.kind,
    externalId: draft.ref,
    url: draft.url ?? null,
    actor: draft.actor ?? null,
    container: draft.repo,
    thread: draft.number === null ? null : String(draft.number),
    untrustedText: draft.text.filter(Boolean).join('\n\n').slice(0, 8000),
    occurredAt,
  });
  return event.success ? [{ event: event.data, pr: draft.isPr ? draft.number : null }] : [];
}

/** `@user`, but not `me@user.com`, `@user-two` or the npm scope `@user/pkg`. */
export function mentions(text: string | null | undefined, user: string | null): boolean {
  if (!text || !user) return false;
  return new RegExp(`(?<![\\w@/.-])@${user}(?![\\w/-])`, 'i').test(text);
}

/** A mention gets its own ref: the same comment may have been seen before as a plain one. */
function buildText(draft: Draft, body: string | null | undefined, user: string | null) {
  return mentions(body, user)
    ? build({ ...draft, kind: 'mention', ref: `mention:${draft.ref}` })
    : build(draft);
}

const time = z.string();
/** GraphQL names a bot without the `[bot]` that REST ends its login with. */
const actor = z
  .object({ login: z.string(), __typename: z.string().optional() })
  .transform(({ login, __typename }) => ({
    login: __typename === 'Bot' && !login.endsWith('[bot]') ? `${login}[bot]` : login,
  }))
  .nullish();
const text = z.string().nullish();
const number = z.number().int().positive();

// --- GET /repos/{owner}/{repo}/events ---

const issue = z.object({
  number,
  title: text,
  body: text,
  html_url: text,
  created_at: time,
  pull_request: z.unknown().optional(),
});
/** The feed sends a minimal pull request: no title, author or `html_url`. */
const pull = z.object({ number });
const common = { created_at: time, actor, repo: z.object({ name: z.string() }) };

const repoEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...common,
    type: z.literal('IssuesEvent'),
    payload: z.object({ action: z.string(), issue }),
  }),
  z.object({
    ...common,
    type: z.literal('IssueCommentEvent'),
    payload: z.object({
      issue,
      comment: z.object({ id: z.number(), body: text, html_url: text, created_at: time }),
    }),
  }),
  z.object({
    ...common,
    type: z.literal('PullRequestEvent'),
    payload: z.object({ action: z.string(), pull_request: pull }),
  }),
  z.object({
    ...common,
    type: z.literal('PullRequestReviewEvent'),
    payload: z.object({
      pull_request: pull,
      review: z.object({ id: z.number(), body: text, html_url: text, submitted_at: time }),
    }),
  }),
  z.object({
    ...common,
    type: z.literal('PullRequestReviewCommentEvent'),
    payload: z.object({
      pull_request: pull,
      comment: z.object({ id: z.number(), body: text, html_url: text, created_at: time }),
    }),
  }),
]);

/** Empty for a type we do not follow and for a payload we cannot read. */
export function fromRepoEvent(raw: unknown, user: string | null): GitHubEvent[] {
  const parsed = repoEventSchema.safeParse(raw);
  if (!parsed.success) return [];
  const e = parsed.data;
  const repo = e.repo.name;
  const base = { repo, actor: e.actor?.login, at: e.created_at };
  const prUrl = (n: number) => `https://github.com/${repo}/pull/${n}`;

  switch (e.type) {
    case 'IssuesEvent': {
      const { action, issue } = e.payload;
      const draft = {
        ...base,
        ref: `issue:${repo}#${issue.number}`,
        number: issue.number,
        isPr: false,
        url: issue.html_url,
        text: [issue.title, issue.body],
      };
      return action === 'opened'
        ? buildText({ ...draft, kind: 'issue_opened', at: issue.created_at }, issue.body, user)
        : build({ ...draft, kind: 'issue_updated', text: [action, issue.title] });
    }
    case 'IssueCommentEvent': {
      const { issue, comment } = e.payload;
      return buildText(
        {
          ...base,
          kind: 'comment',
          ref: `comment:${comment.id}`,
          number: issue.number,
          isPr: Boolean(issue.pull_request),
          at: comment.created_at,
          url: comment.html_url,
          text: [issue.title, comment.body],
        },
        comment.body,
        user
      );
    }
    case 'PullRequestEvent': {
      const { action, pull_request } = e.payload;
      return build({
        ...base,
        kind: action === 'opened' ? 'pr_opened' : 'pr_updated',
        ref: `pr:${repo}#${pull_request.number}`,
        number: pull_request.number,
        isPr: true,
        url: prUrl(pull_request.number),
        text: [action],
      });
    }
    case 'PullRequestReviewEvent': {
      const { pull_request, review } = e.payload;
      return buildText(
        {
          ...base,
          kind: review.body ? 'comment' : 'pr_updated',
          ref: `review:${review.id}`,
          number: pull_request.number,
          isPr: true,
          at: review.submitted_at,
          url: review.html_url ?? prUrl(pull_request.number),
          text: [review.body],
        },
        review.body,
        user
      );
    }
    case 'PullRequestReviewCommentEvent': {
      const { pull_request, comment } = e.payload;
      return buildText(
        {
          ...base,
          kind: 'comment',
          ref: `review_comment:${comment.id}`,
          number: pull_request.number,
          isPr: true,
          at: comment.created_at,
          url: comment.html_url ?? prUrl(pull_request.number),
          text: [comment.body],
        },
        comment.body,
        user
      );
    }
  }
}

// --- GET /repos/{owner}/{repo}/commits/{ref}/check-runs ---

const RED = new Set(['failure', 'timed_out', 'startup_failure']);
const checkRunsSchema = z.object({
  check_runs: z.array(
    z.object({
      name: z.string(),
      head_sha: z.string(),
      conclusion: text,
      completed_at: text,
      html_url: text,
    })
  ),
});

/** One event per red commit, however many of its checks fail and whenever they do. */
export function fromCheckRuns(raw: unknown, repo: string, branch: string): GitHubEvent[] {
  const runs = checkRunsSchema.safeParse(raw);
  if (!runs.success) return [];
  const red = runs.data.check_runs
    .filter((run) => RED.has(run.conclusion ?? '') && run.completed_at)
    .sort((a, b) => a.completed_at!.localeCompare(b.completed_at!));
  const first = red[0];
  if (!first) return [];
  return build({
    kind: 'ci_failed',
    ref: `ci:${repo}@${first.head_sha}`,
    repo,
    number: null,
    isPr: false,
    at: first.completed_at!,
    url: first.html_url,
    actor: null,
    text: [`${branch}: ${red.map((run) => run.name).join(', ')}`],
  }).map(({ event, pr }) => ({ event: { ...event, id: `github:${event.externalId}` }, pr }));
}

// --- GraphQL search ---

const ASSIGNED = `__typename
  ... on AssignedEvent { createdAt actor { __typename login } assignee { ... on User { login } } }`;
/** Pull requests only: GitHub refuses the whole query if an issue's timeline asks for it. */
const REVIEW_REQUESTED = `... on ReviewRequestedEvent {
    createdAt actor { __typename login } requestedReviewer { __typename ... on User { login } }
  }`;
const ITEM = `number title body url createdAt updatedAt author { __typename login }
  repository { nameWithOwner }
  comments(last: 20) { nodes { fullDatabaseId body url createdAt author { __typename login } } }`;
const RESULT = `pageInfo { hasNextPage } nodes {
  __typename
  ... on Issue { ${ITEM} timelineItems(last: 10, itemTypes: [ASSIGNED_EVENT]) { nodes { ${ASSIGNED} } } }
  ... on PullRequest {
    ${ITEM}
    reviews(last: 20) { nodes { fullDatabaseId body url submittedAt author { __typename login } } }
    timelineItems(last: 20, itemTypes: [ASSIGNED_EVENT, REVIEW_REQUESTED_EVENT]) {
      nodes { ${ASSIGNED} ${REVIEW_REQUESTED} }
    }
  }
}`;
export const SEARCH_PAGE = 50;
/** `involves:` is author, assignee, mentions or commenter, so review requests need their own search. */
export const SEARCH_QUERY = `query ($issues: String!, $prs: String!, $reviews: String!, $stale: String!) {
  issues: search(type: ISSUE, first: ${SEARCH_PAGE}, query: $issues) { ${RESULT} }
  prs: search(type: ISSUE, first: ${SEARCH_PAGE}, query: $prs) { ${RESULT} }
  reviews: search(type: ISSUE, first: ${SEARCH_PAGE}, query: $reviews) { ${RESULT} }
  stale: search(type: ISSUE, first: ${SEARCH_PAGE}, query: $stale) {
    nodes { ... on PullRequest { number title url updatedAt repository { nameWithOwner } } }
  }
}`;

export const STALE_PR_MS = 48 * 3_600_000;

export function searchVariables(org: string, user: string, since: number, now: number) {
  const iso = (at: number) => `${new Date(at).toISOString().slice(0, 19)}Z`;
  const updated = iso(since);
  const search = (what: string) =>
    `org:${org} is:open ${what}:${user} updated:>=${updated} sort:updated-asc`;
  return {
    issues: `is:issue ${search('involves')}`,
    prs: `is:pr ${search('involves')}`,
    reviews: `is:pr ${search('review-requested')}`,
    // The ones that went quiet last come first; older ones were reported when they did.
    stale: `org:${org} is:pr is:open involves:${user} updated:<=${iso(now - STALE_PR_MS)} sort:updated-desc`,
  };
}

const nodes = <T extends z.ZodType>(node: T) => z.object({ nodes: z.array(node.nullable()) });
const databaseId = z.union([z.string(), z.number()]);
const searchItemSchema = z.object({
  __typename: z.enum(['Issue', 'PullRequest']),
  number,
  title: text,
  body: text,
  url: z.string(),
  createdAt: time,
  updatedAt: time,
  author: actor,
  repository: z.object({ nameWithOwner: z.string() }),
  comments: nodes(
    z.object({
      fullDatabaseId: databaseId,
      body: text,
      url: text,
      createdAt: time,
      author: actor,
    })
  ),
  reviews: nodes(
    z.object({
      fullDatabaseId: databaseId,
      body: text,
      url: text,
      submittedAt: text, // null while pending
      author: actor,
    })
  ).optional(),
  timelineItems: nodes(
    z.object({
      __typename: z.string(),
      createdAt: time.optional(),
      actor,
      assignee: z.object({ login: z.string().optional() }).nullish(),
      requestedReviewer: z
        .object({ __typename: z.string(), login: z.string().optional() })
        .nullish(),
    })
  ),
});
const staleItemSchema = z.object({
  number,
  title: text,
  url: z.string(),
  updatedAt: time,
  repository: z.object({ nameWithOwner: z.string() }),
});
const resultSchema = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean() }),
  nodes: z.array(z.unknown()),
});
export const searchResponseSchema = z.object({
  issues: resultSchema,
  prs: resultSchema,
  reviews: resultSchema,
  stale: z.object({ nodes: z.array(z.unknown()) }),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

export function fromSearch(response: SearchResponse, user: string): GitHubEvent[] {
  const read = (raw: unknown[], reviewRequested: boolean) =>
    raw.flatMap((node) => {
      const item = searchItemSchema.safeParse(node);
      return item.success ? fromSearchItem(item.data, user, reviewRequested) : [];
    });
  return [
    ...read(response.reviews.nodes, true),
    ...read(response.prs.nodes, false),
    ...read(response.issues.nodes, false),
    ...response.stale.nodes.flatMap(fromStalePr),
  ];
}

/** Once per quiet stretch: the id holds the last activity, the time is when it became stale. */
function fromStalePr(raw: unknown): GitHubEvent[] {
  const pr = staleItemSchema.safeParse(raw);
  if (!pr.success) return [];
  const { number, title, url, updatedAt, repository } = pr.data;
  return build({
    kind: 'pr_stale',
    ref: `stale:${repository.nameWithOwner}#${number}`,
    repo: repository.nameWithOwner,
    number,
    isPr: true,
    at: new Date(Date.parse(updatedAt) + STALE_PR_MS).toISOString(),
    url,
    actor: null,
    text: [title],
  });
}

/**
 * Where a search that was cut short continues: the oldest last item of the cut pages. Null when
 * every page was complete.
 */
export function searchCutAt(response: SearchResponse): number | null {
  const ends = [response.issues, response.prs, response.reviews].flatMap((result) => {
    if (!result.pageInfo.hasNextPage) return [];
    const last = searchItemSchema.pick({ updatedAt: true }).safeParse(result.nodes.at(-1));
    return last.success ? [Date.parse(last.data.updatedAt)] : [];
  });
  return ends.length > 0 ? Math.min(...ends) : null;
}

function fromSearchItem(
  item: z.infer<typeof searchItemSchema>,
  user: string,
  reviewRequested: boolean
): GitHubEvent[] {
  const repo = item.repository.nameWithOwner;
  const subject = `${repo}#${item.number}`;
  const isPr = item.__typename === 'PullRequest';
  const base = { repo, number: item.number, isPr, url: item.url };
  const isUser = (login: string | undefined) => login?.toLowerCase() === user.toLowerCase();
  const found: GitHubEvent[] = [];

  if (mentions(item.body, user)) {
    found.push(
      ...build({
        ...base,
        kind: 'mention',
        ref: `mention:${isPr ? 'pr' : 'issue'}:${subject}`,
        at: item.createdAt,
        actor: item.author?.login,
        text: [item.title, item.body],
      })
    );
  }
  const replies = [
    ...item.comments.nodes.map((n) => n && { ...n, ref: 'comment', at: n.createdAt }),
    ...(item.reviews?.nodes ?? []).map((n) => n && { ...n, ref: 'review', at: n.submittedAt }),
  ];
  for (const reply of replies) {
    if (!reply?.at || !mentions(reply.body, user)) continue;
    found.push(
      ...build({
        ...base,
        kind: 'mention',
        ref: `mention:${reply.ref}:${reply.fullDatabaseId}`,
        at: reply.at,
        url: reply.url ?? item.url,
        actor: reply.author?.login,
        text: [item.title, reply.body],
      })
    );
  }

  const timeline = item.timelineItems.nodes;
  const assigned = timeline
    .filter((n) => n?.__typename === 'AssignedEvent' && isUser(n.assignee?.login))
    .at(-1);
  // A team request names the team, or nothing the token may read; the search already matched it.
  const requested = reviewRequested
    ? timeline
        .filter(
          (n) =>
            n?.__typename === 'ReviewRequestedEvent' &&
            (n.requestedReviewer?.__typename !== 'User' || isUser(n.requestedReviewer.login))
        )
        .at(-1)
    : undefined;
  for (const [kind, node] of [
    ['assigned', assigned],
    ['review_requested', requested],
  ] as const) {
    if (!node?.createdAt) continue;
    found.push(
      ...build({
        ...base,
        kind,
        ref: `${kind}:${subject}`,
        at: node.createdAt,
        actor: node.actor?.login,
        text: [item.title],
      })
    );
  }
  return found;
}

/**
 * P-03: the Linear source. New and updated issues, and new comments, of the configured teams.
 *
 * The query mirrors the summary fields of `packages/plugins/src/issues/impl/linear/queries.ts`.
 * It is not imported: `@emdash/plugins` depends on this package.
 */
import { z } from 'zod';
import type { FactoryEvent, Proposal } from '../../api/events';
import type { MonitorConfig } from '../../api/monitor';
import type { SecretStore } from '../../api/ports';
import { parseLinearSecret } from '../secrets/send-identity';
import {
  MAX_TEXT,
  OVERLAP_MS,
  requestJson,
  retryAfter,
  SourceFailure,
  type PollContext,
  type SourcePoll,
} from './source';

const API = 'https://api.linear.app/graphql';
export const READY_LABEL = 'factory:ready';

const PERSON = 'name displayName';
const ISSUES_QUERY = `
  query SentinelIssues($team: String!, $since: DateTimeOrDuration!, $after: String) {
    viewer { id ${PERSON} }
    teams(first: 1, filter: { key: { eq: $team } }) { nodes { id } }
    page: issues(
      first: 50, after: $after, orderBy: updatedAt,
      filter: { team: { key: { eq: $team } }, updatedAt: { gt: $since } }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id identifier title description url createdAt updatedAt
        state { type }
        creator { ${PERSON} }
        assignee { ${PERSON} }
        labels(first: 50) { nodes { name } }
        history(first: 10) {
          nodes {
            id createdAt updatedAt
            actor { ... on User { ${PERSON} } }
            toAssignee { ${PERSON} }
          }
        }
      }
    }
  }
`;
// By creation, not update: an edited comment must not be triaged, or answered, twice.
const COMMENTS_QUERY = `
  query SentinelComments($team: String!, $since: DateTimeOrDuration!, $after: String) {
    viewer { id ${PERSON} }
    teams(first: 1, filter: { key: { eq: $team } }) { nodes { id } }
    page: comments(
      first: 50, after: $after, orderBy: createdAt,
      filter: { issue: { team: { key: { eq: $team } } }, createdAt: { gt: $since } }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes { id body url createdAt user { id ${PERSON} } issue { id } }
    }
  }
`;

const nodes = <T extends z.ZodType>(node: T) => z.object({ nodes: z.array(node) });
const person = z.object({ name: z.string().nullish(), displayName: z.string().nullish() });
const viewerSchema = person.extend({ id: z.string() });
const pageSchema = <T extends z.ZodType>(node: T) =>
  z.object({
    data: z.object({
      viewer: viewerSchema,
      teams: nodes(z.unknown()),
      page: nodes(node).extend({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
      }),
    }),
  });
const issueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullish(),
  url: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  state: z.object({ type: z.string() }).nullish(),
  creator: person.nullish(),
  assignee: person.nullish(),
  labels: nodes(z.object({ name: z.string() })),
  history: nodes(
    z.object({
      id: z.string(),
      createdAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
      actor: person.nullish(),
      toAssignee: person.nullish(),
    })
  ),
});
const commentSchema = z.object({
  id: z.string(),
  body: z.string(),
  url: z.string(),
  createdAt: z.iso.datetime(),
  user: viewerSchema.nullish(),
  issue: z.object({ id: z.string() }),
});
const errorsSchema = z.object({
  errors: z.array(z.object({ extensions: z.object({ code: z.string() }).optional() })).min(1),
});

type Person = z.infer<typeof person>;
const nameOf = (value: Person | null | undefined) => value?.displayName ?? value?.name ?? null;
const DONE = ['completed', 'canceled', 'cancelled', 'duplicate'];

/** Linear stores a mention as `@name` or as the profile's URL. */
function mentions(text: string, names: (string | null | undefined)[]): boolean {
  return names.some((name) => {
    if (!name) return false;
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:(?<![\\w.])@|/profiles/)${literal}(?![\\w-])`, 'i').test(text);
  });
}

/** Linear's reset headers are epoch milliseconds. */
function limitReset(headers: Headers, exhaustedOnly: boolean): number | null {
  const resets = ['requests', 'complexity'].flatMap((kind) => {
    const remaining = headers.get(`x-ratelimit-${kind}-remaining`);
    const reset = Number(headers.get(`x-ratelimit-${kind}-reset`) ?? NaN);
    return reset > 0 && (remaining === '0' || !exhaustedOnly) ? [{ remaining, reset }] : [];
  });
  const exhausted = resets.filter((r) => r.remaining === '0');
  const used = exhausted.length ? exhausted : resets;
  return used.length ? Math.max(...used.map((r) => r.reset)) : null;
}

export function createLinearSource({
  secrets,
  fetch: request = fetch,
}: {
  secrets: SecretStore;
  fetch?: typeof fetch;
}) {
  return async function pollLinear(
    config: MonitorConfig,
    { cursors, now, signal }: PollContext
  ): Promise<SourcePoll> {
    const teams = config.linear?.teams ?? [];
    const user = config.linear?.user ?? config.github?.user ?? null; // as in the send check
    const isUser = (value: Person | null | undefined) =>
      user !== null &&
      [value?.name, value?.displayName].some((n) => n?.toLowerCase() === user.toLowerCase());

    const result: SourcePoll = {
      enabled: true,
      events: [],
      proposals: [],
      cursors: {},
      error: null,
      retryAt: null,
    };
    for (const key of teams.flatMap((team) => [`${team}:issues`, `${team}:comments`])) {
      result.cursors[key] = cursors[key] ?? new Date(now).toISOString();
    }
    const secret = await secrets.get('linear-api-key');
    if (!secret.success) return { ...result, error: 'config' };
    const { token } = parseLinearSecret(secret.data);

    /** Every page after the cursor, newest first. The cursor moves only once all are read. */
    async function readAll<T extends z.ZodType<{ createdAt: string; updatedAt?: string }>>(
      query: string,
      node: T,
      team: string,
      key: string
    ) {
      const cursor = result.cursors[key]!;
      const since = Date.parse(cursor) - OVERLAP_MS;
      const found: z.infer<T>[] = [];
      let after: string | null = null;
      for (;;) {
        const reply = await requestJson(request, API, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            query,
            variables: { team, since: new Date(since).toISOString(), after },
          }),
          signal,
        });
        const failed = errorsSchema.safeParse(reply.body);
        const codes = failed.success ? failed.data.errors.map((e) => e.extensions?.code) : [];
        if (reply.status === 429 || codes.includes('RATELIMITED')) {
          const retryAt = retryAfter(reply.headers, now) ?? limitReset(reply.headers, false);
          throw new SourceFailure('rate_limited', retryAt);
        }
        if (
          reply.status === 401 ||
          reply.status === 403 ||
          codes.includes('AUTHENTICATION_ERROR')
        ) {
          throw new SourceFailure('auth_expired');
        }
        if (reply.status >= 500) throw new SourceFailure('network');
        if (failed.success || reply.status !== 200) throw new SourceFailure('config');
        const parsed = pageSchema(node).safeParse(reply.body);
        if (!parsed.success) throw new SourceFailure('network');
        const { viewer, teams: visible, page } = parsed.data.data;
        // A mistyped key, or a team the app cannot see, would otherwise look like a quiet one.
        if (visible.nodes.length === 0) throw new SourceFailure('config');
        result.retryAt = limitReset(reply.headers, true) ?? result.retryAt;
        found.push(...(page.nodes as z.infer<T>[]));
        const next = page.pageInfo.endCursor ?? null;
        if (page.pageInfo.hasNextPage && next !== null && next !== after) {
          if (result.retryAt !== null) throw new SourceFailure('rate_limited', result.retryAt);
          after = next;
          continue;
        }
        const newest = Math.max(
          Date.parse(cursor),
          ...found.map((n) => Date.parse(n.updatedAt ?? n.createdAt))
        );
        return { viewer, since, found, commit: () => advance(key, newest) };
      }
    }
    const advance = (key: string, at: number) => {
      result.cursors[key] = new Date(at).toISOString();
    };

    async function readTeam(team: string) {
      const issues = await readAll(ISSUES_QUERY, issueSchema, team, `${team}:issues`);
      const isNew = (at: string) => Date.parse(at) > issues.since;
      for (const issue of issues.found) {
        const text = `${issue.title}\n\n${issue.description ?? ''}`.trim();
        const opened = isNew(issue.createdAt);
        // Linear groups nearby changes into one entry: an assignment can join one that was already
        // read, which then keeps its `createdAt` and only moves its `updatedAt`.
        // ponytail: away and back to the user within one entry looks like any other change to it.
        const assignments = issue.history.nodes.filter(
          (h) => isUser(h.toAssignee) && (isNew(h.createdAt) || isNew(h.updatedAt))
        );
        const found: FactoryEvent[] = [];
        // `isNew` stays true in a quiet team, so an id must not change on a later edit: each event
        // is keyed on when it happened, an assignment on its history entry, and the seen ids drop
        // the repeats. With no such entry it has its own key too, or an issue already reported as
        // opened would hide it.
        const add = (
          kind: FactoryEvent['kind'],
          at: string,
          actor: Person | null | undefined,
          key = at
        ) =>
          found.push({
            id: `linear:${issue.identifier}:${key}`,
            source: 'linear',
            kind,
            externalId: issue.identifier,
            url: issue.url,
            actor: nameOf(actor),
            container: team,
            thread: issue.id,
            untrustedText: text.slice(0, MAX_TEXT),
            occurredAt: Date.parse(at),
          });
        if (opened) {
          const kind = mentions(text, [user, nameOf(issues.viewer)])
            ? 'mention'
            : isUser(issue.assignee) && assignments.length === 0
              ? 'assigned'
              : 'issue_opened';
          const key = kind === 'assigned' ? `assigned:${issue.createdAt}` : undefined;
          add(kind, issue.createdAt, issue.creator, key);
        }
        for (const h of assignments) add('assigned', h.updatedAt, h.actor, `assigned:${h.id}`);
        // Against `createdAt`: a later change can move the `updatedAt` of an assignment already seen.
        const reported = [...(opened ? [issue] : []), ...assignments];
        if (reported.every((r) => Date.parse(r.createdAt) < Date.parse(issue.updatedAt))) {
          add('issue_updated', issue.updatedAt, issue.history.nodes[0]?.actor);
        }
        result.events.push(...found);

        // By rule, without triage. The label confers no trust: this is only ever a proposal (R4-9).
        const ready = issue.labels.nodes.some((label) => label.name === READY_LABEL);
        if (ready && !DONE.includes(issue.state?.type ?? '')) {
          result.proposals.push({
            id: `linear-issue:${issue.identifier}`,
            eventId: found.at(-1)!.id,
            url: issue.url,
            jobSource: { kind: 'linear-issue', externalId: issue.identifier },
            title: issue.title.slice(0, 120),
            body: (issue.description ?? '').slice(0, 4000),
            state: 'open',
            createdAt: now,
          } satisfies Proposal);
        }
      }
      issues.commit();

      const comments = await readAll(COMMENTS_QUERY, commentSchema, team, `${team}:comments`);
      for (const comment of comments.found) {
        // No user: an integration's comment. Ours: a reply `send()` posted. Neither needs Lucas.
        if (!comment.user || comment.user.id === comments.viewer.id) continue;
        result.events.push({
          id: `linear:${comment.id}:${comment.createdAt}`,
          source: 'linear',
          kind: mentions(comment.body, [user, nameOf(comments.viewer)]) ? 'mention' : 'comment',
          externalId: comment.id,
          url: comment.url,
          actor: nameOf(comment.user),
          container: team,
          thread: comment.issue.id,
          untrustedText: comment.body.slice(0, MAX_TEXT),
          occurredAt: Date.parse(comment.createdAt),
        });
      }
      comments.commit();
    }

    for (const team of teams) {
      try {
        await readTeam(team);
      } catch (error) {
        if (!(error instanceof SourceFailure)) throw error;
        result.error = error.kind;
        result.retryAt = error.retryAt ?? result.retryAt;
        if (error.kind !== 'config') break; // the next team would fail the same way
      }
    }
    return result;
  };
}

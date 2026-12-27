/**
 * The GitHub source (P-02): a read-only Sentinel token per org, the `involves:` and
 * `review-requested:` searches every 2 minutes, and repo events plus check runs of the default
 * branch with `If-None-Match`. It never calls `/notifications`, which only knows the token's own
 * user (R5-19). Every cursor starts at "now".
 */
import type { Clock } from '@emdash/shared/scheduling';
import { z } from 'zod';
import type { FactoryEvent } from '../../api/events';
import type { GitHubAppTokenMinter } from '../../api/ports';
import {
  fromCheckRuns,
  fromRepoEvent,
  fromSearch,
  searchCutAt,
  searchResponseSchema,
  SEARCH_QUERY,
  searchVariables,
  type GitHubEvent,
} from './github-events';
import type { PollRound, SourceError } from './poller';

export const GITHUB_POLL_MS = 60_000;
const SEARCH_EVERY_MS = 120_000;
const REPO_LIST_EVERY_MS = 3_600_000;
/** GitHub's search index lags; what the overlap reads twice is dropped as seen. */
const SEARCH_OVERLAP_MS = 10 * 60_000;
/** Shorter than the store keeps seen ids. */
const LOOK_BACK_MS = 14 * 24 * 3_600_000;
const EVENTS_PAGE = 100;
const MAX_EVENT_PAGES = 3; // GitHub keeps 300 events
const MAX_REPO_PAGES = 10;
const MIN_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 3_600_000;
const MAX_FACTORY_PRS = 500;

const API = 'https://api.github.com';
/** The builder identity that opens every factory PR. */
export const FACTORY_PR_AUTHOR = 'nb-bot';
/** The Sentinel App must hold all four, or GitHub refuses to mint and the source is `auth_expired`. */
const READ = { metadata: 'read', issues: 'read', pull_requests: 'read', checks: 'read' } as const;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const cursorSchema = z.object({
  search: z.record(z.string(), z.object({ since: z.number(), next: z.number() })),
  repos: z.record(
    z.string(),
    z.object({
      since: z.number(),
      newest: z.number(),
      eventsTag: z.string().optional(),
      checksTag: z.string().optional(),
    })
  ),
  /** `owner/repo#12`, lower case: every PR the desktop has published in a fleet row. */
  factoryPrs: z.array(z.string()),
});
type Cursor = z.infer<typeof cursorSchema>;

const repoListSchema = z.object({
  repositories: z.array(
    z.object({
      full_name: z.string(),
      default_branch: z.string(),
      archived: z.boolean().optional(),
      disabled: z.boolean().optional(),
    })
  ),
});
const pullSchema = z.object({
  user: z.object({ login: z.string() }).nullable(),
  head: z.object({ repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ repo: z.object({ full_name: z.string() }) }),
});
const graphqlSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.object({ type: z.string().optional() })).optional(),
});

/** `stop` ends the org's round; otherwise the next repo is still worth a try. */
class PollFailure extends Error {
  constructor(
    readonly reason: SourceError,
    readonly stop: boolean
  ) {
    super(reason);
  }
}

/** The one shown in `monitor.status` when a round hits several. */
const SEVERITY: SourceError[] = ['auth_expired', 'rate_limited', 'config', 'network'];

export interface GitHubSourceOptions {
  config: { orgs: string[]; user: string | null };
  clock: Clock;
  tokenMinter: GitHubAppTokenMinter;
  /** The PR urls in the desktop's fleet rows. */
  publishedPrs: () => string[];
  cursor: unknown;
  /** Hands over new events and saves the cursor; throws if either fails. */
  deliver: (events: FactoryEvent[], cursor: unknown) => void;
  fetch: typeof fetch;
}

export function createGitHubSource(options: GitHubSourceOptions) {
  const { config, clock, tokenMinter, publishedPrs, deliver, fetch: request } = options;
  const saved = cursorSchema.safeParse(options.cursor);
  let cursor: Cursor = saved.success ? saved.data : { search: {}, repos: {}, factoryPrs: [] };

  const repoLists = new Map<
    string,
    { at: number; repos: Array<{ name: string; branch: string }> }
  >();
  const factoryPrs = new Map<string, boolean>();
  const nextSearchAt = new Map<string, number>();
  let notBefore = 0;
  let strikes = 0;
  let pollIntervalMs = 0;

  const save = (found: GitHubEvent[], next: Cursor) => {
    deliver(
      found.map((f) => f.event),
      next
    );
    cursor = next;
  };

  /** One org's authenticated requests. ponytail: one rate-limit hold for all orgs and both APIs. */
  function client(token: string, signal: AbortSignal) {
    return async (path: string, init: { etag?: string; body?: object } = {}) => {
      if (clock.now() < notBefore) throw new PollFailure('rate_limited', true);
      let response: Response;
      let text: string;
      try {
        response = await request(`${API}${path}`, {
          method: init.body ? 'POST' : 'GET',
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'user-agent': 'ninebrains-sentinel',
            'x-github-api-version': '2022-11-28',
            ...(init.etag && { 'if-none-match': init.etag }),
          },
          body: init.body && JSON.stringify(init.body),
          redirect: 'manual', // a moved repo answers 301: handled like a missing one
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
        text = await response.text();
      } catch {
        throw new PollFailure('network', true);
      }
      const { status, headers } = response;
      const spent = headers.get('x-ratelimit-remaining') === '0';
      const throttled =
        status === 429 ||
        (status === 403 && (spent || headers.has('retry-after') || /rate limit/i.test(text)));
      if (throttled) {
        const wait = Math.min(MIN_BACKOFF_MS * 2 ** strikes++, MAX_BACKOFF_MS);
        notBefore = Math.max(clock.now() + wait, askedToWaitUntil(headers));
        throw new PollFailure('rate_limited', true);
      }
      // The last request the limit allows still counts; the next one would not.
      if (spent) notBefore = askedToWaitUntil(headers);
      if (status === 401) throw new PollFailure('auth_expired', true);
      if (status >= 500) throw new PollFailure('network', false);

      const seconds = Number(headers.get('x-poll-interval'));
      if (seconds > 0) pollIntervalMs = Math.max(pollIntervalMs, seconds * 1000);
      let body: unknown = null;
      if (response.ok) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new PollFailure('network', false);
        }
      }
      return { status, ok: response.ok, body, etag: headers.get('etag') ?? undefined };
    };
  }
  type Get = ReturnType<typeof client>;

  /** `Retry-After`, else the reset time of a spent limit; 0 when GitHub names neither. */
  function askedToWaitUntil(headers: Headers): number {
    const retryAfter = Number(headers.get('retry-after'));
    if (retryAfter > 0) return clock.now() + retryAfter * 1000;
    const reset = Number(headers.get('x-ratelimit-reset'));
    return headers.get('x-ratelimit-remaining') === '0' && reset > 0 ? reset * 1000 : 0;
  }

  async function listRepos(org: string, get: Get) {
    const known = repoLists.get(org);
    if (known && clock.now() - known.at < REPO_LIST_EVERY_MS) return known.repos;
    const repos: Array<{ name: string; branch: string }> = [];
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const reply = await get(`/installation/repositories?per_page=100&page=${page}`);
      const list = repoListSchema.safeParse(reply.body);
      if (!list.success) throw new PollFailure('config', true);
      const { repositories } = list.data;
      for (const repo of repositories) {
        if (repo.archived || repo.disabled) continue;
        repos.push({ name: repo.full_name, branch: repo.default_branch });
      }
      if (repositories.length < 100) break;
    }
    repoLists.set(org, { at: clock.now(), repos });
    return repos;
  }

  /**
   * A factory PR has all three: a number the desktop published, `nb-bot` as its author and a head in
   * the same repo. The branch name proves nothing, since anyone can choose it.
   */
  async function isFactoryPr(repo: string, pr: number, get: Get): Promise<boolean> {
    const key = `${repo}#${pr}`.toLowerCase();
    if (!cursor.factoryPrs.includes(key)) return false;
    const known = factoryPrs.get(key);
    if (known !== undefined) return known;
    const reply = await get(`/repos/${repo}/pulls/${pr}`);
    const pull = pullSchema.safeParse(reply.body);
    if (!pull.success) return false; // gone or unreadable: showing it is the safe side
    const { user, head, base } = pull.data;
    const own = user?.login === FACTORY_PR_AUTHOR && head.repo?.full_name === base.repo.full_name;
    factoryPrs.set(key, own);
    return own;
  }

  async function keep(found: GitHubEvent[], since: number, get: Get): Promise<GitHubEvent[]> {
    const from = Math.max(since, clock.now() - LOOK_BACK_MS);
    const kept: GitHubEvent[] = [];
    for (const item of found) {
      if (item.event.occurredAt < from) continue;
      if (item.pr !== null && (await isFactoryPr(item.event.container, item.pr, get))) continue;
      kept.push(item);
    }
    return kept;
  }

  async function search(org: string, user: string, get: Get) {
    const now = clock.now();
    const at = cursor.search[org] ?? { since: now, next: now };
    const body = { query: SEARCH_QUERY, variables: searchVariables(org, user, at.next, now) };
    const reply = graphqlSchema.safeParse((await get('/graphql', { body })).body);
    if (reply.success && reply.data.errors?.some((e) => e.type === 'RATE_LIMITED')) {
      notBefore = Math.max(notBefore, clock.now() + MIN_BACKOFF_MS);
      throw new PollFailure('rate_limited', true);
    }
    // Errors on single fields (a team the token may not read) come with usable data.
    const response = searchResponseSchema.safeParse(reply.data?.data);
    if (!response.success) throw new PollFailure('config', false);

    const found = await keep(fromSearch(response.data, user), at.since, get);
    const next = searchCutAt(response.data) ?? Math.max(at.next, now - SEARCH_OVERLAP_MS);
    save(found, { ...cursor, search: { ...cursor.search, [org]: { since: at.since, next } } });
    nextSearchAt.set(org, now + SEARCH_EVERY_MS);
  }

  const repoCursor = (repo: string): Cursor['repos'][string] =>
    cursor.repos[repo] ?? { since: clock.now(), newest: clock.now() };
  const withRepo = (repo: string, at: Cursor['repos'][string]): Cursor => ({
    ...cursor,
    repos: { ...cursor.repos, [repo]: at },
  });

  async function pollEvents(org: string, repo: string, get: Get) {
    const at = repoCursor(repo);
    const path = `/repos/${repo}/events?per_page=${EVENTS_PAGE}`;
    const first = await get(path, { etag: at.eventsTag });
    if (first.status === 304) return;
    if (!first.ok) {
      repoLists.delete(org); // moved or no longer selected: the next round asks again
      throw new PollFailure('config', false);
    }
    const events: unknown[] = [];
    let newest = at.newest;
    let page: unknown = first.body;
    for (let n = 1; ; n++) {
      const items = z.array(z.unknown()).catch([]).parse(page);
      events.push(...items);
      const times = items.map((item) => createdAt(item)).filter((t) => t > 0);
      newest = Math.max(newest, ...times);
      const more = items.length === EVENTS_PAGE && Math.min(...times) > at.newest;
      if (!more || n === MAX_EVENT_PAGES) break;
      const next = await get(`${path}&page=${n + 1}`);
      if (!next.ok) break;
      page = next.body;
    }
    const all = events.flatMap((raw) => fromRepoEvent(raw, config.user)).reverse(); // oldest first
    const found = await keep(all, at.since, get);
    save(found, withRepo(repo, { ...at, newest, eventsTag: first.etag }));
  }

  async function pollChecks(repo: string, branch: string, get: Get) {
    const at = repoCursor(repo);
    const path = `/repos/${repo}/commits/${encodeURIComponent(branch)}/check-runs?per_page=100`;
    const reply = await get(path, { etag: at.checksTag });
    // An empty repo has no commit to check.
    if ([304, 404, 409, 422].includes(reply.status)) return;
    if (!reply.ok) throw new PollFailure('config', false);
    const found = await keep(fromCheckRuns(reply.body, repo, branch), at.since, get);
    save(found, withRepo(repo, { ...at, checksTag: reply.etag }));
  }

  async function pollOrg(org: string, signal: AbortSignal, note: (failure: unknown) => void) {
    if (!LOGIN.test(org)) throw new PollFailure('config', true);
    // ponytail: a token revoked before it expires is retried from the minter's cache for up to
    // 55 minutes after access returns; give `mint` a way to drop it if that ever matters.
    const minted = await tokenMinter.mint(`${org}/*`, READ);
    if (!minted.success) {
      throw new PollFailure(minted.error === 'auth' ? 'auth_expired' : 'network', true);
    }
    const get = client(minted.data.token, signal);
    /** A failure of one repo does not hide the others. */
    const attempt = async (work: Promise<void>) => {
      try {
        await work;
      } catch (failure) {
        if (!(failure instanceof PollFailure) || failure.stop) throw failure;
        note(failure);
      }
    };

    const repos = await listRepos(org, get);
    const { user } = config;
    if (user && !LOGIN.test(user)) note(new PollFailure('config', false));
    else if (user && clock.now() >= (nextSearchAt.get(org) ?? 0)) {
      await attempt(search(org, user, get));
    }
    for (const { name, branch } of repos) {
      await attempt(pollEvents(org, name, get));
      await attempt(pollChecks(name, branch, get));
    }
  }

  return {
    async poll(signal: AbortSignal): Promise<PollRound> {
      const failures = new Set<SourceError>();
      const note = (failure: unknown) => {
        if (!(failure instanceof PollFailure)) throw failure;
        failures.add(failure.reason);
      };
      pollIntervalMs = 0;
      rememberFactoryPrs();
      for (const org of config.orgs) {
        try {
          await pollOrg(org, signal, note);
        } catch (failure) {
          note(failure);
        }
        if (signal.aborted) break;
      }
      if (failures.size === 0) strikes = 0;
      return {
        error: SEVERITY.find((reason) => failures.has(reason)) ?? null,
        intervalMs: pollIntervalMs,
        retryAt: notBefore,
      };
    },
  };

  /** Kept past the fleet row, which disappears before the last events about its PR arrive. */
  function rememberFactoryPrs() {
    const keys = publishedPrs().flatMap((url) => {
      const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
      return match ? [`${match[1]}#${match[2]}`.toLowerCase()] : [];
    });
    const fresh = keys.filter((key) => !cursor.factoryPrs.includes(key));
    if (fresh.length === 0) return;
    const next = [...cursor.factoryPrs, ...new Set(fresh)].slice(-MAX_FACTORY_PRS);
    save([], { ...cursor, factoryPrs: next });
  }
}

const createdAt = (item: unknown) => {
  const parsed = z.object({ created_at: z.string() }).safeParse(item);
  return parsed.success ? Date.parse(parsed.data.created_at) || 0 : 0;
};

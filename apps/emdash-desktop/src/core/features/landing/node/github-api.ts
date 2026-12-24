/** K-02/K-03: the GitHub calls main makes with the builder PAT. None of them merges. */

export interface GitHubApiOptions {
  /** Default `https://api.github.com`. */
  apiUrl?: string;
  fetch?: typeof fetch;
}

export interface BuilderIdentity {
  name: string;
  email: string;
}

export interface DraftPullRequest {
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
}

const BUILDER_LOGIN = 'nb-bot';

async function call<T>(
  options: GitHubApiOptions,
  token: string,
  path: string,
  init: { method?: string; body?: unknown; text?: boolean } = {}
): Promise<{ data: T; headers: Headers }> {
  const response = await (options.fetch ?? fetch)(
    `${options.apiUrl ?? 'https://api.github.com'}${path}`,
    {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'ninebrains',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(30_000),
    }
  );
  // The body may echo request data, so only the status goes into the error.
  if (!response.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path}: ${response.status}`);
  const data = init.text ? await response.text() : await response.json();
  return { data: data as T, headers: response.headers };
}

/** The pre-push tripwire on the credential main is about to use: nb-bot, fine-grained. */
export async function checkBuilderCredential(
  options: GitHubApiOptions,
  token: string
): Promise<BuilderIdentity> {
  const { data, headers } = await call<{ login: string; id: number }>(options, token, '/user');
  const scopes = headers.get('x-oauth-scopes');
  if (!token.startsWith('github_pat_') || data.login !== BUILDER_LOGIN || scopes) {
    throw new Error(
      `Refusing to push: the project's GitHub credential is not ${BUILDER_LOGIN}'s fine-grained ` +
        `token (login ${data.login}${scopes ? ', classic or OAuth token' : ''}).`
    );
  }
  return { name: data.login, email: `${data.id}+${data.login}@users.noreply.github.com` };
}

/**
 * Whether the token reaches `repo` with push access.
 * ponytail: on a public repo GitHub answers for the account, not the token's repository list;
 * only a write would tell those apart.
 */
export async function canPush(
  options: GitHubApiOptions,
  token: string,
  repo: string
): Promise<boolean> {
  const { data } = await call<{ permissions?: { push?: boolean } }>(
    options,
    token,
    `/repos/${repo}`
  );
  return data.permissions?.push === true;
}

/** Opens the draft PR for the branch, or rewrites the open one. Returns its number. */
export async function upsertDraftPullRequest(
  options: GitHubApiOptions,
  token: string,
  { repo, head, base, title, body }: DraftPullRequest
): Promise<number> {
  const owner = repo.split('/')[0];
  const query = `state=open&head=${encodeURIComponent(`${owner}:${head}`)}`;
  const open = await call<Array<{ number: number }>>(
    options,
    token,
    `/repos/${repo}/pulls?${query}`
  );
  const existing = open.data[0]?.number;
  if (existing !== undefined) {
    await call(options, token, `/repos/${repo}/pulls/${existing}`, {
      method: 'PATCH',
      body: { title, body, base },
    });
    return existing;
  }
  const created = await call<{ number: number }>(options, token, `/repos/${repo}/pulls`, {
    method: 'POST',
    body: { title, body, base, head, draft: true },
  });
  return created.data.number;
}

export interface MergeFacts {
  mergeSha: string;
  headSha: string;
  mergedBy: string | null;
  mergedAt: number;
}

/** What PR sync does not carry about a merge. */
export async function readMerge(
  options: GitHubApiOptions,
  token: string,
  repo: string,
  number: number
): Promise<MergeFacts> {
  const { data } = await call<{
    merge_commit_sha: string;
    merged_at: string;
    merged_by: { login: string } | null;
    head: { sha: string };
  }>(options, token, `/repos/${repo}/pulls/${number}`);
  return {
    mergeSha: data.merge_commit_sha,
    headSha: data.head.sha,
    mergedBy: data.merged_by?.login ?? null,
    mergedAt: Date.parse(data.merged_at),
  };
}

/** Takes the PR out of draft. REST has no call for it. */
export async function markReadyForReview(
  options: GitHubApiOptions,
  token: string,
  repo: string,
  number: number
): Promise<void> {
  const pull = await call<{ node_id: string }>(options, token, `/repos/${repo}/pulls/${number}`);
  const { data } = await call<{ errors?: unknown[] }>(options, token, '/graphql', {
    method: 'POST',
    body: {
      query:
        'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) ' +
        '{ pullRequest { isDraft } } }',
      variables: { id: pull.data.node_id },
    },
  });
  if (data.errors?.length) throw new Error(`GitHub could not mark PR #${number} ready for review.`);
}

/** The end of an Actions job's log. */
export async function readJobLogTail(
  options: GitHubApiOptions,
  token: string,
  repo: string,
  jobId: string,
  length: number
): Promise<string> {
  const { data } = await call<string>(options, token, `/repos/${repo}/actions/jobs/${jobId}/logs`, {
    text: true,
  });
  return data.slice(-length);
}

/** The check runs on a branch's tip. ponytail: first 100 only, no legacy commit statuses. */
export async function readBranchCi(
  options: GitHubApiOptions,
  token: string,
  repo: string,
  branch: string
): Promise<'green' | 'red' | 'pending' | 'unknown'> {
  const { data } = await call<{
    check_runs: Array<{ status: string; conclusion: string | null }>;
  }>(
    options,
    token,
    `/repos/${repo}/commits/${encodeURIComponent(branch)}/check-runs?per_page=100`
  );
  const runs = data.check_runs;
  if (runs.length === 0) return 'unknown';
  if (runs.some((r) => ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion ?? ''))) {
    return 'red';
  }
  return runs.some((r) => r.status !== 'completed') ? 'pending' : 'green';
}

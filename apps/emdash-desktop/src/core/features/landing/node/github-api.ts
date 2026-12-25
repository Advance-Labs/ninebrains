/** K-02: the GitHub calls main makes with the builder PAT: who it is, its repo, the draft PR. */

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
  init: { method?: string; body?: unknown } = {}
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
  return { data: (await response.json()) as T, headers: response.headers };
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

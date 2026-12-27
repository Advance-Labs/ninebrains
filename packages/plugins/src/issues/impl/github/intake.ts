/** Ninebrains J-03: the reads behind the software factory's GitHub issue trust rule. */
import { err, ok, type Result } from '@emdash/shared';
import type { ConnectedIntegrationHostContext } from '../../../integrations/host';
import {
  createGitHubClient,
  readGitHubCredentials,
} from '../../../integrations/impl/github/client';
import { toGitHubIntegrationError } from '../../../integrations/impl/github/error';
import { resolveGitHubRepository } from '../../../integrations/impl/github/repo-resolver';
import type { IntegrationError } from '../../../integrations/types';
import type {
  IssueCollaboratorPermission,
  IssueGetOpts,
  IssueHistory,
  IssueLabelOpts,
  IssueListResult,
} from '../../types';
import { toIssueData } from './mapper';

function connect(host: ConnectedIntegrationHostContext, repositoryUrl: string | undefined) {
  const credentials = readGitHubCredentials(host.credentials);
  if (!credentials.success) return err(credentials.error);
  const repository = resolveGitHubRepository(credentials.data, repositoryUrl);
  if (!repository.success) return err(repository.error);
  const { owner, repo } = repository.data;
  return ok({ octokit: createGitHubClient(credentials.data), owner, repo });
}

export async function listIssuesByLabel(
  host: ConnectedIntegrationHostContext,
  opts: IssueLabelOpts
): Promise<IssueListResult> {
  const github = connect(host, opts.repositoryUrl);
  if (!github.success) return err(github.error);
  const { octokit, owner, repo } = github.data;
  try {
    // All pages: an issue missing here is treated as closed or unlabeled.
    const issues = await octokit.paginate(octokit.rest.issues.listForRepo, {
      owner,
      repo,
      labels: opts.label,
      state: 'open',
      per_page: 100,
    });
    return ok(issues.filter((issue) => !issue.pull_request).map(toIssueData));
  } catch (error) {
    return err(toGitHubIntegrationError(error, 'Unable to fetch GitHub issues.'));
  }
}

const HISTORY_QUERY = `
query ($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      title body url lastEditedAt
      editor { __typename login }
      userContentEdits(first: 100) {
        pageInfo { hasNextPage }
        nodes { createdAt editedAt editor { __typename login } }
      }
      timelineItems(first: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on LabeledEvent { createdAt actor { __typename login } label { name } }
          ... on RenamedTitleEvent { createdAt actor { __typename login } }
        }
      }
    }
  }
}`;

type Actor = { __typename: string; login: string } | null;
type Connection<T> = { pageInfo: { hasNextPage: boolean }; nodes: T[] };
type HistoryResponse = {
  repository: {
    issue: {
      title: string;
      body: string;
      url: string;
      lastEditedAt: string | null;
      editor: Actor;
      userContentEdits: Connection<{
        createdAt: string;
        editedAt: string | null;
        editor: Actor;
      }>;
      timelineItems: Connection<
        { createdAt: string; actor: Actor } & (
          | { __typename: 'LabeledEvent'; label: { name: string } }
          | { __typename: 'RenamedTitleEvent' }
        )
      >;
    } | null;
  } | null;
};

const user = (actor: Actor) => (actor?.__typename === 'User' ? actor.login : null);

/**
 * A 403 about the token's permissions. Secondary rate limits and abuse blocks are 403 too, so
 * anything else, or anything with `retry-after`, is transient.
 */
function isMissingPermission(error: unknown): boolean {
  const { status, message, response } = error as {
    status?: number;
    message?: string;
    response?: { headers?: Record<string, unknown> };
  };
  return (
    status === 403 &&
    !response?.headers?.['retry-after'] &&
    /Resource not accessible by|Must have push access/i.test(message ?? '')
  );
}

export async function getIssueHistory(
  host: ConnectedIntegrationHostContext,
  opts: IssueGetOpts
): Promise<Result<IssueHistory, IntegrationError>> {
  const github = connect(host, opts.repositoryUrl);
  if (!github.success) return err(github.error);
  const { octokit, owner, repo } = github.data;
  try {
    const data = await octokit.graphql<HistoryResponse>(HISTORY_QUERY, {
      owner,
      repo,
      number: Number(opts.identifier.replace('#', '')),
    });
    const issue = data.repository?.issue;
    if (!issue) {
      return err({ type: 'not_found_or_no_access', message: 'GitHub issue was not found.' });
    }
    const history: IssueHistory = {
      title: issue.title,
      body: issue.body,
      url: issue.url,
      labels: [],
      edits: issue.userContentEdits.nodes.map((edit) => ({
        actor: user(edit.editor),
        at: Date.parse(edit.editedAt ?? edit.createdAt),
      })),
      complete:
        !issue.userContentEdits.pageInfo.hasNextPage && !issue.timelineItems.pageInfo.hasNextPage,
    };
    // Checked on its own, so a deleted revision cannot hide the latest edit.
    if (issue.lastEditedAt) {
      history.edits.push({ actor: user(issue.editor), at: Date.parse(issue.lastEditedAt) });
    }
    for (const event of issue.timelineItems.nodes) {
      const entry = { actor: user(event.actor), at: Date.parse(event.createdAt) };
      if (event.__typename === 'LabeledEvent') {
        history.labels.push({ ...entry, label: event.label.name });
      } else {
        history.edits.push(entry);
      }
    }
    return ok(history);
  } catch (error) {
    return err(toGitHubIntegrationError(error, 'Unable to read the GitHub issue history.'));
  }
}

export async function getCollaboratorPermission(
  host: ConnectedIntegrationHostContext,
  opts: { repositoryUrl?: string; login: string }
): Promise<Result<IssueCollaboratorPermission, IntegrationError>> {
  const github = connect(host, opts.repositoryUrl);
  if (!github.success) return err(github.error);
  const { octokit, owner, repo } = github.data;
  try {
    const { data } = await octokit.rest.repos.getCollaboratorPermissionLevel({
      owner,
      repo,
      username: opts.login,
    });
    const permission = data.permission;
    return ok(
      permission === 'admin' || permission === 'write' || permission === 'read'
        ? permission
        : 'none'
    );
  } catch (error) {
    const mapped = toGitHubIntegrationError(error, 'Unable to read the GitHub permission.');
    // Anything transient stays an error, so it never reads as "not a maintainer".
    if (mapped.type === 'not_found_or_no_access') return ok('none');
    if (mapped.type === 'auth_failed' && isMissingPermission(error)) {
      return ok('forbidden');
    }
    return err(mapped);
  }
}

export async function listRepositoryAdmins(
  host: ConnectedIntegrationHostContext,
  opts: { repositoryUrl?: string }
): Promise<Result<string[], IntegrationError>> {
  const github = connect(host, opts.repositoryUrl);
  if (!github.success) return err(github.error);
  const { octokit, owner, repo } = github.data;
  try {
    const admins = await octokit.paginate(octokit.rest.repos.listCollaborators, {
      owner,
      repo,
      permission: 'admin',
      per_page: 100,
    });
    return ok(admins.filter((admin) => admin.type === 'User').map((admin) => admin.login));
  } catch (error) {
    return err(toGitHubIntegrationError(error, 'Unable to list the repository admins.'));
  }
}

/**
 * Software-factory reads of GitHub issues (J-03), through the GitHub issues plugin with the
 * `nb-bot` builder PAT (R2-7). Read use only, and never the app's OAuth token.
 */
import {
  issuesPluginRegistry,
  type IIssuesBehavior,
  type IssueCollaboratorPermission,
  type IssueData,
  type IssueHistory,
} from '@emdash/plugins/issues';
import { err, ok, type Result } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { isFineGrainedPat } from '@core/features/exec-runs/api/node/factory-credentials';

export const BUILDER_LOGIN = 'nb-bot';

export type FactoryIssueError = { message: string };

/** `repo` is `owner/name` on github.com. */
export interface FactoryIssueReader {
  listByLabel(repo: string, label: string): Promise<Result<IssueData[], FactoryIssueError>>;
  history(repo: string, identifier: string): Promise<Result<IssueHistory, FactoryIssueError>>;
  permission(
    repo: string,
    login: string
  ): Promise<Result<IssueCollaboratorPermission, FactoryIssueError>>;
  admins(repo: string): Promise<Result<string[], FactoryIssueError>>;
}

export type FactoryIssueReaderDependencies = {
  listAccounts(): Promise<Array<{ accountId: string; login: string; host: string }>>;
  getToken(
    host: string,
    context: { accountId: string }
  ): Promise<{ success: true; data: string } | { success: false }>;
};

export function createFactoryIssueReader(
  dependencies: FactoryIssueReaderDependencies
): FactoryIssueReader {
  async function connect(repo: string) {
    const account = (await dependencies.listAccounts()).find(
      (a) => a.host === 'github.com' && a.login.toLowerCase() === BUILDER_LOGIN
    );
    const token = account
      ? await dependencies.getToken(account.host, { accountId: account.accountId })
      : undefined;
    const behavior: IIssuesBehavior | undefined =
      issuesPluginRegistry.get('github')?.behavior.issues;
    if (!token?.success || !isFineGrainedPat(token.data) || !behavior) {
      return err({
        message: `Connect the ${BUILDER_LOGIN} account with a fine-grained token first.`,
      });
    }
    return ok({
      behavior,
      // Failures come back as results; the service logs them.
      host: {
        log: noopLogger,
        credentials: { accessToken: token.data, apiBaseUrl: 'https://api.github.com' },
      },
      repositoryUrl: `https://github.com/${repo}`,
    });
  }

  async function call<T>(
    repo: string,
    run: (
      github: Extract<Awaited<ReturnType<typeof connect>>, { success: true }>['data']
    ) => Promise<Result<T, FactoryIssueError>> | undefined
  ): Promise<Result<T, FactoryIssueError>> {
    const github = await connect(repo);
    if (!github.success) return github;
    return (await run(github.data)) ?? err({ message: 'GitHub intake reads are unavailable.' });
  }

  return {
    listByLabel: (repo, label) =>
      call(repo, ({ behavior, host, repositoryUrl }) =>
        behavior.listIssuesByLabel?.(host, { repositoryUrl, label })
      ),
    history: (repo, identifier) =>
      call(repo, ({ behavior, host, repositoryUrl }) =>
        behavior.getIssueHistory?.(host, { repositoryUrl, identifier })
      ),
    permission: (repo, login) =>
      call(repo, ({ behavior, host, repositoryUrl }) =>
        behavior.getCollaboratorPermission?.(host, { repositoryUrl, login })
      ),
    admins: (repo) =>
      call(repo, ({ behavior, host, repositoryUrl }) =>
        behavior.listRepositoryAdmins?.(host, { repositoryUrl })
      ),
  };
}

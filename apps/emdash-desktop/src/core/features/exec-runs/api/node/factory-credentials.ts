/**
 * H-05, SEC-49: what agent lanes may hold once the factory is on. Every caller is gated on
 * `FACTORY_ENABLED`; with it off, nothing here runs. These are env and config limits on a
 * cooperating CLI. The boundary against a hostile one is the sandbox and U-1.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveLaneGitPaths } from './lane-git-paths';

/** Only fine-grained PATs reach an agent: not the app's OAuth token, not a classic one. */
export const isFineGrainedPat = (token: string): boolean => token.startsWith('github_pat_');

/** What `gh` sees instead of a login: a token that authenticates nobody. */
export const NO_GITHUB_LOGIN = 'ninebrains-no-github-login';

/**
 * The env that leaves `gh` with the session's fine-grained PAT or nothing. An empty config dir is
 * not enough, because `gh` also reads the OS keychain; only a non-empty `GH_TOKEN` outranks it.
 */
export function agentGitHubCliEnv(
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const pat = [env.GH_TOKEN, env.GITHUB_TOKEN].find((token) => token && isFineGrainedPat(token));
  return {
    GH_CONFIG_DIR: '/dev/null',
    GH_TOKEN: pat ?? NO_GITHUB_LOGIN,
    ...(env.GITHUB_TOKEN && !isFineGrainedPat(env.GITHUB_TOKEN) ? { GITHUB_TOKEN: '' } : {}),
  };
}

/**
 * The one SSH key a sandboxed lane may read (R4-3). `NINEBRAINS_DEV_SSH_KEY` in the app's env
 * names another file. Missing file: the lane has no SSH identity.
 */
export const devSshKeyPath = (): string =>
  process.env.NINEBRAINS_DEV_SSH_KEY || join(homedir(), '.ssh', 'ninebrains_dev');

/** `GIT_SSH_COMMAND` for that key, and only that key. */
export const devGitSshCommand = (key: string): string =>
  `ssh -i '${key.replaceAll("'", `'\\''`)}' -o IdentitiesOnly=yes`;

const NINEBRAINS_REMOTE = /github\.com[:/]+advance-labs\/ninebrains(\.git)?\/?\s*$/im;

/** Whether a local worktree belongs to the ninebrains repo. Unreadable counts as yes. */
export function isNinebrainsRepo(worktree: string): boolean {
  try {
    const git = resolveLaneGitPaths(worktree);
    if (!git) return false;
    return NINEBRAINS_REMOTE.test(readFileSync(join(git.commonDir, 'config'), 'utf8'));
  } catch {
    return true;
  }
}

/** Egress for attended Claude lanes: git and package registries, never the GitHub API. */
export const ATTENDED_EGRESS_ALLOWED = [
  'localhost',
  '127.0.0.1',
  'github.com',
  'codeload.github.com',
  '*.githubusercontent.com',
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
] as const;

export const ATTENDED_EGRESS_DENIED = ['api.github.com', 'uploads.github.com'] as const;

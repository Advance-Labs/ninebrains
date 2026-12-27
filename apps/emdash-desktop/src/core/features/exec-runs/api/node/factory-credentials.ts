/**
 * H-05, SEC-49: what agent lanes may hold once the factory is on. Every caller is gated on
 * `FACTORY_ENABLED`; with it off, nothing here runs. These are env and config limits on a
 * cooperating CLI. The boundary against a hostile one is the sandbox and U-1.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveLaneGitPaths } from './lane-git-paths';

/** Only fine-grained PATs reach an agent: not the app's OAuth token, not a classic one. */
export const isFineGrainedPat = (token: string): boolean => token.startsWith('github_pat_');

/** What `gh` sees instead of a login: a token that authenticates nobody. */
export const NO_GITHUB_LOGIN = 'ninebrains-no-github-login';

/**
 * An empty `gh` config dir. It must be a real directory: with a `/dev/null` there, `gh` fails on
 * every command. Outside userData, which lanes cannot read.
 */
function emptyGhConfigDir(): string {
  const dir = join(homedir(), '.ninebrains', 'gh-none');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'hosts.yml'), '');
  return dir;
}

/**
 * The env that leaves `gh` with the session's fine-grained PAT or nothing. Pass the session's own
 * vars, never the app's `process.env`: an ambient PAT may hold admin or workflow rights. An empty
 * config dir is not enough, because `gh` also reads the OS keychain; only a non-empty `GH_TOKEN`
 * outranks it.
 */
export function agentGitHubCliEnv(
  sessionVars: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const own = (token: string | undefined) => (token && isFineGrainedPat(token) ? token : undefined);
  const githubToken = own(sessionVars.GITHUB_TOKEN);
  return {
    GH_CONFIG_DIR: emptyGhConfigDir(),
    GH_TOKEN: own(sessionVars.GH_TOKEN) ?? githubToken ?? NO_GITHUB_LOGIN,
    // Always set: the PTY env allowlist would otherwise carry the desktop's own.
    GITHUB_TOKEN: githubToken ?? '',
    // Tells tmux to carry these limits into a new session (`tmux-commands.ts`). A PAT then shows,
    // briefly, in the tmux client's argv.
    NB_TMUX_FORWARD_AGENT_ENV: '1',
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

/**
 * Any host counts: an SSH port, `ssh.github.com`, an SSH alias and an `insteadOf` prefix all reach
 * the same repo.
 */
const NINEBRAINS_REMOTE = /[:/]advance-labs\/+ninebrains(\.git)?\/*\s*$/im;

/** Whether a local worktree belongs to the ninebrains repo. Missing or unreadable counts as yes. */
export function isNinebrainsRepo(worktree: string): boolean {
  try {
    const git = resolveLaneGitPaths(worktree);
    if (!git) return !existsSync(worktree);
    return NINEBRAINS_REMOTE.test(readFileSync(join(git.commonDir, 'config'), 'utf8'));
  } catch {
    return true;
  }
}

/** The same for a project on another host, from its remote URLs. Unreadable counts as yes. */
export async function isNinebrainsProject(remoteUrls: () => Promise<string[]>): Promise<boolean> {
  try {
    return (await remoteUrls()).some((url) => NINEBRAINS_REMOTE.test(url));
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

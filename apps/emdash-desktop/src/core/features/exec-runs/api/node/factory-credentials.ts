/**
 * H-05, SEC-49: what agent lanes may hold once the factory is on. Every caller is gated on
 * `FACTORY_ENABLED`; with it off, nothing here runs. These are env and config limits on a
 * cooperating CLI. The boundary against a hostile one is the sandbox and U-1.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveLaneGitPaths } from './lane-git-paths';

/** Only fine-grained PATs reach an agent: not the app's OAuth token, not a classic one. */
export const isFineGrainedPat = (token: string): boolean => token.startsWith('github_pat_');

/** Blanks every broader GitHub token the launch env would otherwise inherit. */
export function blankBroadGitHubTokens(
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) {
    const value = env[key];
    if (value && !isFineGrainedPat(value)) out[key] = '';
  }
  return out;
}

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

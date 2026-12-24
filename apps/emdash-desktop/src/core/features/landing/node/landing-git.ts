/**
 * K-02: git in repositories main owns (the T33 pattern). Nothing here runs git with the worker
 * worktree's config or hooks: the worker's objects are only read, through
 * `objects/info/alternates`. Every call goes through `hardenGitExec` with no system or global
 * config, so the only config in play is what `git init --template=` wrote.
 *
 * One bare mirror per repository holds the base branches main fetched itself; each push gets a
 * fresh bare repository that borrows from the mirror and the worker's object store.
 */
import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBoundExec, hardenGitExec, type BoundExec } from '@emdash/core/services/exec/api';
import { buildScrubbedCommandEnv } from '@core/features/exec-runs/api/node/run-env';

const MAX_DIFF = 64 * 1024 * 1024;
const TIMEOUT_MS = 10 * 60_000;
export const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Token from the child's env only: never argv, never on disk. */
const ASKPASS = `#!/bin/sh
case "$1" in
  Username*) echo x-access-token ;;
  *) printf '%s\\n' "$NINEBRAINS_PUSH_TOKEN" ;;
esac
`;

export interface LandingGitOptions {
  /** Main's own data dir for the mirrors, push repos and the askpass helper. */
  dir: string;
  /** Built by main from the job's `owner/name`; never read from a worker-writable config. */
  remoteUrlOf(repo: string): string;
  gitBinary?: string;
  parentEnv?: Readonly<Record<string, string | undefined>>;
}

export interface BaseFetch {
  repo: string;
  baseBranch: string;
  jobId: string;
  token: string;
  /** The worker repository's object store, borrowed read-only. */
  workerObjects: string;
}

export interface PushRepo {
  readonly baseTip: string;
  /** Throws unless `baseSha` is the fetched tip or one of its ancestors (R8-sec-B3). */
  assertOnBase(baseSha: string): Promise<void>;
  mergeBase(headSha: string): Promise<string>;
  squash(input: {
    headSha: string;
    baseSha: string;
    message: string;
    name: string;
    email: string;
  }): Promise<string>;
  /** The squash commit's full diff and its raw commit object, as latin1. */
  published(sha: string, baseSha: string): Promise<string[]>;
  push(sha: string, branch: string): Promise<void>;
  dispose(): Promise<void>;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

export async function openPushRepo(
  options: LandingGitOptions,
  fetch: BaseFetch
): Promise<PushRepo> {
  const { repo, baseBranch, jobId, token, workerObjects } = fetch;
  if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw new Error(`Invalid repository name: ${repo}`);
  if (!/^[\w][\w./-]*$/.test(baseBranch) || baseBranch.includes('..')) {
    throw new Error(`Invalid base branch: ${baseBranch}`);
  }
  if (!/^[\w-]+$/.test(jobId)) throw new Error(`Invalid job id: ${jobId}`);
  if (await exists(join(workerObjects, 'info', 'alternates'))) {
    throw new Error("The worker's object store has alternates of its own; refusing to chain them.");
  }
  await mkdir(options.dir, { recursive: true });
  const askpass = join(options.dir, 'askpass.sh');
  await writeFile(askpass, ASKPASS);
  await chmod(askpass, 0o700);

  const env: NodeJS.ProcessEnv = {
    ...buildScrubbedCommandEnv(options.parentEnv ?? process.env),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const authed = { ...env, GIT_ASKPASS: askpass, NINEBRAINS_PUSH_TOKEN: token };
  const git: BoundExec = hardenGitExec(
    createBoundExec({ file: options.gitBinary ?? 'git', cwd: options.dir, env }),
    'app-write'
  );
  const run = async (cwd: string, args: string[], extra: NodeJS.ProcessEnv = env) =>
    (await git.exec(args, { cwd, env: extra, timeoutMs: TIMEOUT_MS })).stdout.trim();
  // GitHub repositories are sha1; a sha256 worker store fails closed at the first read.
  const init = (path: string) => run(options.dir, ['init', '-q', '--bare', '--template=', path]);

  const url = options.remoteUrlOf(repo);
  const mirror = join(options.dir, 'mirrors', `${repo.replace('/', '__')}.git`);
  if (!(await exists(join(mirror, 'HEAD')))) await init(mirror);
  const ref = `refs/nb/${jobId}`;
  await run(
    mirror,
    ['-c', 'gc.auto=0', 'fetch', '-q', '--no-tags', url, `+refs/heads/${baseBranch}:${ref}`],
    authed
  );
  const baseTip = await run(mirror, ['rev-parse', '--verify', `${ref}^{commit}`]);

  const path = join(options.dir, 'push', `${jobId}.git`);
  await rm(path, { recursive: true, force: true });
  await init(path);
  await writeFile(
    join(path, 'objects', 'info', 'alternates'),
    `${join(mirror, 'objects')}\n${workerObjects}\n`
  );

  const assertSha = (sha: string) => {
    if (!SHA.test(sha)) throw new Error(`Invalid commit id: ${sha}`);
  };
  const latin1 = async (args: string[]) =>
    (await git.execBuffer(args, { cwd: path, env, maxBuffer: MAX_DIFF })).stdout.toString('latin1');

  return {
    baseTip,
    async assertOnBase(baseSha) {
      assertSha(baseSha);
      await run(path, ['merge-base', '--is-ancestor', baseSha, baseTip]).catch(() => {
        throw new Error(`The verified base ${baseSha} is not on ${baseBranch}.`);
      });
    },
    async mergeBase(headSha) {
      assertSha(headSha);
      return run(path, ['merge-base', baseTip, headSha]);
    },
    async squash({ headSha, baseSha, message, name, email }) {
      assertSha(headSha);
      assertSha(baseSha);
      const who = {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
      };
      return run(path, ['commit-tree', `${headSha}^{tree}`, '-p', baseSha, '-m', message], {
        ...env,
        ...who,
      });
    },
    async published(sha, baseSha) {
      return [
        await latin1(['diff', '--text', '--no-renames', '--no-color', baseSha, sha]),
        await latin1(['cat-file', 'commit', sha]),
      ];
    },
    async push(sha, branch) {
      assertSha(sha);
      await run(path, ['push', '-q', '--no-verify', url, `+${sha}:refs/heads/${branch}`], authed);
    },
    dispose: () => rm(path, { recursive: true, force: true }),
  };
}

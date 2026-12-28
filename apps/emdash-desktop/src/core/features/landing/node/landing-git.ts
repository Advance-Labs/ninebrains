/**
 * K-02: git in repositories main owns (the T33 pattern). Nothing here runs git with the worker
 * worktree's config or hooks: the worker's objects are only read. Every call goes through
 * `hardenGitExec` with no system or global config, so the only config in play is what
 * `git init --template=` wrote.
 *
 * One bare mirror per repository holds the base branches main fetched itself; each push gets a
 * fresh bare repository that borrows from the mirror only. The worker's object store is untrusted:
 * git believes its commit-graph and does not rehash what it reads, so it is visible only to the
 * calls that read the worker's commit (`GIT_ALTERNATE_OBJECT_DIRECTORIES`), ancestry is decided in
 * the mirror, and what gets scanned and pushed is imported through `index-pack --strict`, which
 * names every object by its own bytes. The gates' checkouts are copied from the same repository,
 * so they read the bytes that get pushed.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createBoundExec, hardenGitExec, type BoundExec } from '@emdash/core/services/exec/api';
import { buildScrubbedCommandEnv } from '@core/features/exec-runs/api/node/run-env';
import type { ChangedPath } from '../api';

const MAX_DIFF = 64 * 1024 * 1024;
const TIMEOUT_MS = 10 * 60_000;
/** Neither index is verified against the objects it describes. */
const NO_INDEXES = ['-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false'];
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
  /** The bare repository itself, main's own. */
  readonly path: string;
  readonly baseTip: string;
  /** Throws unless `baseSha` is the fetched tip or one of its ancestors (R8-sec-B3). */
  assertOnBase(baseSha: string): Promise<void>;
  mergeBase(headSha: string): Promise<string>;
  /** The tree id of a commit, the worker's included: read from bytes that hash to `sha`. */
  treeOf(sha: string): Promise<string>;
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
  setHead(sha: string): Promise<void>;
  /** A file as of a commit on the base branch, from what main fetched; undefined if absent. */
  readBaseFile(baseSha: string, file: string): Promise<string | undefined>;
  dispose(): Promise<void>;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

/** git as main runs it: scrubbed env, no system or global config, token through askpass only. */
async function mainGit(options: LandingGitOptions, token: string) {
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
    (
      await git.exec([...NO_INDEXES, ...args], {
        cwd,
        env: extra,
        timeoutMs: TIMEOUT_MS,
        maxBuffer: MAX_DIFF,
      })
    ).stdout.trim();
  // GitHub repositories are sha1; a sha256 worker store fails closed at the first read.
  const init = (path: string) => run(options.dir, ['init', '-q', '--bare', '--template=', path]);
  return { git, env, authed, run, init };
}

interface PipeEnd {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** `pack-objects` of `revs` in one repository, piped into `index-pack` for another. */
async function pipeObjects(
  git: BoundExec,
  { revs, pack, index }: { revs: string[]; pack: PipeEnd; index: PipeEnd }
): Promise<void> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const from = await git.spawn([...NO_INDEXES, 'pack-objects', ...pack.args, '--stdout', '-q'], {
    cwd: pack.cwd,
    env: pack.env,
    signal,
  });
  const to = await git.spawn([...NO_INDEXES, 'index-pack', ...index.args, '--stdin'], {
    cwd: index.cwd,
    env: index.env,
    signal,
  });
  const exits = [from, to].map((child) => once(child, 'close'));
  from.stderr.resume();
  to.stderr.resume();
  to.stdout.resume();
  from.stdin.on('error', () => {});
  from.stdin.end(revs.map((rev) => `${rev}\n`).join(''));
  // The exit codes decide. index-pack exits at the pack's checksum, and node then closes its stdin:
  // when pack-objects is slower to exit, a complete copy ends in "premature close" here.
  await pipeline(from.stdout, to.stdin).catch(() => {});
  const codes = (await Promise.all(exits)).map(([code]) => code);
  if (codes.some((code) => code !== 0)) {
    throw new Error('git could not copy the objects.');
  }
}

/** The bare mirror of `repo`, with `refspec` fetched from GitHub by main. */
const mirrorPath = (options: LandingGitOptions, repo: string) =>
  join(options.dir, 'mirrors', `${repo.replace('/', '__')}.git`);

function assertNames(repo: string, baseBranch: string, jobId: string): void {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw new Error(`Invalid repository name: ${repo}`);
  if (!/^[\w][\w./-]*$/.test(baseBranch) || baseBranch.includes('..')) {
    throw new Error(`Invalid base branch: ${baseBranch}`);
  }
  if (!/^[\w-]+$/.test(jobId)) throw new Error(`Invalid job id: ${jobId}`);
}

export async function openPushRepo(
  options: LandingGitOptions,
  fetch: BaseFetch
): Promise<PushRepo> {
  const { repo, baseBranch, jobId, token, workerObjects } = fetch;
  assertNames(repo, baseBranch, jobId);
  if (await exists(join(workerObjects, 'info', 'alternates'))) {
    throw new Error("The worker's object store has alternates of its own; refusing to chain them.");
  }
  const { git, env, authed, run, init } = await mainGit(options, token);

  const url = options.remoteUrlOf(repo);
  const mirror = mirrorPath(options, repo);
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
  await writeFile(join(path, 'objects', 'info', 'alternates'), `${join(mirror, 'objects')}\n`);
  const reading = { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: workerObjects };

  const assertSha = (sha: string) => {
    if (!SHA.test(sha)) throw new Error(`Invalid commit id: ${sha}`);
  };
  const latin1 = async (args: string[]) =>
    (
      await git.execBuffer([...NO_INDEXES, ...args], { cwd: path, env, maxBuffer: MAX_DIFF })
    ).stdout.toString('latin1');
  const assertOnBase = async (baseSha: string) => {
    assertSha(baseSha);
    await run(mirror, ['merge-base', '--is-ancestor', baseSha, baseTip]).catch(() => {
      throw new Error(`The verified base ${baseSha} is not on ${baseBranch}.`);
    });
  };
  // git does not rehash what it reads, so a forged commit object could name any tree.
  const treeOf = async (sha: string) => {
    assertSha(sha);
    const { stdout } = await git.execBuffer([...NO_INDEXES, 'cat-file', 'commit', sha], {
      cwd: path,
      env: reading,
      maxBuffer: MAX_DIFF,
    });
    const hash = createHash(sha.length === 40 ? 'sha1' : 'sha256')
      .update(`commit ${stdout.length}\0`)
      .update(stdout)
      .digest('hex');
    const tree = /^tree ([0-9a-f]+)\n/.exec(stdout.toString('latin1'))?.[1];
    if (hash !== sha || !tree) throw new Error(`Commit ${sha} does not match its own bytes.`);
    return tree;
  };
  const objectsIn = async (tree: string, readEnv: NodeJS.ProcessEnv) => {
    const list = await run(path, ['ls-tree', '-r', '-t', '--full-tree', tree], readEnv);
    const entries = list.split('\n').map((line) => line.split(/\s/, 3));
    // Submodule commits are not ours to send.
    return [tree, ...entries.filter(([, type]) => type && type !== 'commit').map((e) => e[2]!)];
  };
  /** Copies `tree`'s objects that the base tree lacks, each one rehashed on the way in. */
  const importTree = async (tree: string, baseSha: string) => {
    const have = new Set(await objectsIn(`${baseSha}^{tree}`, env));
    const want = [...new Set(await objectsIn(tree, reading))].filter((oid) => !have.has(oid));
    await pipeObjects(git, {
      revs: want,
      pack: { args: [], cwd: path, env: reading },
      index: { args: ['--strict'], cwd: path, env },
    }).catch(() => {
      throw new Error("The worker's objects did not verify; refusing to push them.");
    });
  };

  return {
    path,
    baseTip,
    assertOnBase,
    treeOf,
    async mergeBase(headSha) {
      assertSha(headSha);
      const base = await run(path, ['merge-base', baseTip, headSha], reading);
      await assertOnBase(base);
      return base;
    },
    async squash({ headSha, baseSha, message, name, email }) {
      assertSha(baseSha);
      const tree = await treeOf(headSha);
      await importTree(tree, baseSha);
      const who = {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
      };
      return run(path, ['commit-tree', tree, '-p', baseSha, '-m', message], {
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
      // K-03 compares later heads and merges with this commit, after the branch has moved.
      await run(path, ['push', '-q', '--no-verify', mirror, `+${sha}:refs/nb/pushed/${jobId}`]);
    },
    async setHead(sha) {
      assertSha(sha);
      await run(path, ['update-ref', '--no-deref', 'HEAD', sha]);
    },
    async readBaseFile(baseSha, file) {
      await assertOnBase(baseSha);
      if (!(await run(path, ['ls-tree', baseSha, '--', file]))) return undefined;
      return run(path, ['cat-file', 'blob', `${baseSha}:${file}`]);
    },
    dispose: () => rm(path, { recursive: true, force: true }),
  };
}

export interface SyncRepo {
  /** The base branch as GitHub has it now, fetched by main. */
  readonly baseTip: string;
  /** The PR branch as GitHub has it now; null unless asked for. */
  readonly head: string | null;
  parents(sha: string): Promise<string[]>;
  isAncestor(ancestor: string, sha: string): Promise<boolean>;
  /** Whether `sha`'s tree is exactly that of a clean merge of `a` and `b`. */
  isMergeOf(sha: string, a: string, b: string): Promise<boolean>;
  changedPaths(from: string, to: string): Promise<ChangedPath[]>;
  /**
   * Copies `tip`'s history into the job's object store, down to `known`, which it already has.
   * git runs in the mirror only, so none of the worker's config or hooks is read.
   */
  handOver(workerObjects: string, tip: string, known?: string): Promise<void>;
}

/** K-03: reads GitHub's side of one job's PR, in main's own mirror. Never the worker's objects. */
export async function openSyncRepo(
  options: LandingGitOptions,
  fetch: Omit<BaseFetch, 'workerObjects'> & { withHead: boolean }
): Promise<SyncRepo> {
  const { repo, baseBranch, jobId, token, withHead } = fetch;
  assertNames(repo, baseBranch, jobId);
  const { git, env, authed, run, init } = await mainGit(options, token);
  const mirror = mirrorPath(options, repo);
  if (!(await exists(join(mirror, 'HEAD')))) await init(mirror);
  const fetched = async (from: string, as: string) => {
    const ref = `refs/nb/sync/${jobId}/${as}`;
    await run(
      mirror,
      ['-c', 'gc.auto=0', 'fetch', '-q', '--no-tags', options.remoteUrlOf(repo), `+${from}:${ref}`],
      authed
    );
    return run(mirror, ['rev-parse', '--verify', `${ref}^{commit}`]);
  };
  const baseTip = await fetched(`refs/heads/${baseBranch}`, 'base');
  const head = withHead ? await fetched(`refs/heads/factory/${jobId}`, 'head') : null;
  const check = (...shas: string[]) => {
    for (const sha of shas) if (!SHA.test(sha)) throw new Error(`Invalid commit id: ${sha}`);
  };
  const succeeds = (args: string[]) =>
    run(mirror, args).then(
      () => true,
      () => false
    );

  return {
    baseTip,
    head,
    async parents(sha) {
      check(sha);
      return (await run(mirror, ['rev-list', '--parents', '-n', '1', sha])).split(' ').slice(1);
    },
    async isAncestor(ancestor, sha) {
      check(ancestor, sha);
      return succeeds(['merge-base', '--is-ancestor', ancestor, sha]);
    },
    async isMergeOf(sha, a, b) {
      check(sha, a, b);
      // A conflicting or impossible merge exits non-zero: not a match.
      const merged = await run(mirror, ['merge-tree', '--write-tree', a, b]).catch(() => null);
      return merged === (await run(mirror, ['rev-parse', `${sha}^{tree}`]));
    },
    async handOver(workerObjects, tip, known) {
      const revs = known ? [tip, `^${known}`] : [tip];
      check(tip, ...(known ? [known] : []));
      // No ref: a fresh pack outlives the redo, and nothing is written among the worker's refs.
      await pipeObjects(git, {
        revs,
        pack: { args: ['--revs'], cwd: mirror, env },
        index: { args: [], cwd: mirror, env: { ...env, GIT_OBJECT_DIRECTORY: workerObjects } },
      });
    },
    async changedPaths(from, to) {
      check(from, to);
      const raw = await run(mirror, ['diff-tree', '-r', '-z', '-M', '--raw', from, to]);
      const fields = raw.split('\0');
      const paths: ChangedPath[] = [];
      for (let i = 0; fields[i]?.startsWith(':'); ) {
        const [oldMode, newMode, , , status] = fields[i]!.slice(1).split(' ');
        const renamed = /^[RC]/.test(status!);
        const mode = newMode === '000000' ? oldMode : newMode;
        paths.push({
          path: fields[i + (renamed ? 2 : 1)]!,
          previousPath: renamed ? fields[i + 1]! : null,
          mode:
            mode === '120000'
              ? 'symlink'
              : mode === '160000'
                ? 'submodule'
                : mode === '100755'
                  ? 'executable'
                  : 'file',
          modeChanged: oldMode !== newMode && oldMode !== '000000' && newMode !== '000000',
        });
        i += renamed ? 3 : 2;
      }
      return paths;
    },
  };
}

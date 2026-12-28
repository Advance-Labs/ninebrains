import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExecError } from '#services/exec/api';
import { executeCreateWorktree } from './create-worktree';
import { executeDeleteWorktree } from './delete-worktree';
import { createRegistryGitContext, type RegistryGitContext } from './git-context';

// Unit tests for the foreground pipeline's resolve-base stage (spec:
// workspace-activation-speed): creation never fetches when the base ref resolves
// locally; an unresolvable remote-shaped ref triggers exactly one targeted fetch.

const gitContext = createRegistryGitContext();

function git(cwd: string, ...args: string[]): string {
  // Since git 2.54 a commit leaves a detached `git worktree prune` behind, which could delete the
  // unfinished entries these tests make.
  return execFileSync('git', ['-c', 'maintenance.auto=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function makeRepo(root: string, name: string): Promise<string> {
  const repoPath = path.join(root, name);
  await fs.mkdir(repoPath, { recursive: true });
  git(repoPath, 'init', '--initial-branch=main');
  await fs.writeFile(path.join(repoPath, 'README.md'), `# ${name}\n`);
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-m', 'initial');
  return repoPath;
}

/**
 * Seeds a bare "remote" carrying a PR-style ref (refs/pull/7/head) whose commit is not
 * on main, plus main itself. Returns the remote path and the PR head's OID.
 */
async function makePrRemote(
  root: string,
  name: string
): Promise<{ originPath: string; prHeadOid: string }> {
  const seed = await makeRepo(root, `${name}-seed`);
  git(seed, 'checkout', '-b', 'pr-source');
  await fs.writeFile(path.join(seed, 'pr-change.txt'), 'from the PR\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'pr change');
  const prHeadOid = git(seed, 'rev-parse', 'HEAD');
  const originPath = path.join(root, `${name}.git`);
  git(root, 'init', '--bare', originPath);
  git(seed, 'push', originPath, 'main', 'HEAD:refs/pull/7/head');
  return { originPath, prHeadOid };
}

describe('executeCreateWorktree resolve-base', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-create-')));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('creates from a locally resolvable ref with zero network (unreachable remote)', async () => {
    const repoPath = await makeRepo(root, 'repo');
    // A remote that would hang or fail: resolve-base must never touch it.
    git(repoPath, 'remote', 'add', 'origin', path.join(root, 'missing.git'));

    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'local-wt'),
      branch: 'feature/local',
      baseRef: 'main',
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
    expect(stages).toEqual(['inspect', 'resolve-base', 'add-worktree', 'verify']);
  });

  it('recreates a worktree deleted from disk without git worktree remove', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = path.join(root, 'vanished-wt');
    git(repoPath, 'worktree', 'add', '-b', 'feature/vanished', worktreePath, 'main');
    // rm -rf (Finder, another agent): the branch survives, still registered to the dead path.
    await fs.rm(worktreePath, { recursive: true, force: true });

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      branch: 'feature/vanished',
      baseRef: 'main',
      onStage: () => {},
    });

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
    expect(git(worktreePath, 'branch', '--show-current')).toBe('feature/vanished');
  });

  it('frees the branch of a deleted worktree whose directory came back without .git', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const deadPath = path.join(root, 'dead-wt');
    git(repoPath, 'worktree', 'add', '-b', 'feature/half-gone', deadPath, 'main');
    // rm -rf while a dev server still writes its cache there.
    await fs.rm(deadPath, { recursive: true, force: true });
    await fs.mkdir(path.join(deadPath, 'node_modules'), { recursive: true });

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'other-wt'),
      branch: 'feature/half-gone',
      baseRef: 'main',
      onStage: () => {},
    });

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
  });

  it('fetches only the missing remote-shaped base ref — no tags, no other branches', async () => {
    const seed = await makeRepo(root, 'seed');
    git(seed, 'checkout', '-b', 'feature/base');
    await fs.writeFile(path.join(seed, 'base.txt'), 'base\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-m', 'base branch');
    git(seed, 'tag', 'v1');
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    git(seed, 'push', originPath, 'main', 'feature/base', 'v1');

    const repoPath = await makeRepo(root, 'repo');
    git(repoPath, 'remote', 'add', 'origin', originPath);
    expect(git(repoPath, 'branch', '-r')).toBe('');

    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'remote-wt'),
      branch: 'feature/from-remote',
      baseRef: 'origin/feature/base',
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({ status: 'succeeded' });
    expect(stages).toContain('fetch-base');
    const remoteRefs = git(repoPath, 'for-each-ref', 'refs/remotes', '--format=%(refname)');
    expect(remoteRefs).toBe('refs/remotes/origin/feature/base');
    expect(git(repoPath, 'tag')).toBe('');
    expect(
      git(repoPath, 'for-each-ref', 'refs/heads/feature/from-remote', '--format=%(upstream:short)')
    ).toBe('');
  });

  it("fails creation cleanly with git's error when the remote base ref does not exist", async () => {
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    const repoPath = await makeRepo(root, 'repo');
    git(repoPath, 'remote', 'add', 'origin', originPath);

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'doomed-wt'),
      branch: 'feature/doomed',
      baseRef: 'origin/never-pushed',
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'resolve-base' });
  });
});

// Integration tests for the gitSetup stages (spec: pr-workspace-model provisioning):
// fetch-branch materializes refs/heads/<branch> from an arbitrary source ref with a
// plain (never force) refspec, configure-branch writes upstream tracking and the PR
// breadcrumb idempotently, and failures stage-tag and roll back like every other stage.
describe('executeCreateWorktree gitSetup', () => {
  let root: string;
  let repoPath: string;
  let originPath: string;
  let prHeadOid: string;

  const gitSetup = {
    fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/7/head' },
    upstream: { remote: 'origin', mergeRef: 'refs/pull/7/head' },
    breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/7' },
  };

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-gitsetup-')));
    ({ originPath, prHeadOid } = await makePrRemote(root, 'origin'));
    repoPath = await makeRepo(root, 'repo');
    git(repoPath, 'remote', 'add', 'origin', originPath);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('fetches the source ref into the branch, checks it out, and configures it', async () => {
    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'pr-wt'),
      branch: 'pr/7/fix',
      baseRef: null,
      gitSetup,
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      createdWorktree: true,
      createdBranch: true,
    });
    expect(stages).toEqual([
      'inspect',
      'fetch-branch',
      'add-worktree',
      'configure-branch',
      'verify',
    ]);
    expect(git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix')).toBe(prHeadOid);
    expect(git(path.join(root, 'pr-wt'), 'branch', '--show-current')).toBe('pr/7/fix');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.remote')).toBe('origin');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.merge')).toBe('refs/pull/7/head');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.emdash-pr-url')).toBe(
      'https://github.com/acme/repo/pull/7'
    );
  });

  it('reuses an existing branch untouched (fetch skipped) and still configures it', async () => {
    git(repoPath, 'branch', 'pr/7/fix');
    const localOid = git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix');
    expect(localOid).not.toBe(prHeadOid);

    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'reuse-wt'),
      branch: 'pr/7/fix',
      baseRef: null,
      gitSetup,
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      createdWorktree: true,
      createdBranch: false,
    });
    expect(stages).not.toContain('fetch-branch');
    expect(stages).toContain('configure-branch');
    // The replay rule: refs/heads/<branch> is never force-updated by the host.
    expect(git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix')).toBe(localOid);
    expect(git(repoPath, 'config', 'branch.pr/7/fix.remote')).toBe('origin');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.emdash-pr-url')).toBe(
      'https://github.com/acme/repo/pull/7'
    );
  });

  it('a fetchBranch without upstream or breadcrumb never runs configure-branch', async () => {
    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'plain-wt'),
      branch: 'pr/7/plain',
      baseRef: null,
      gitSetup: { fetchBranch: gitSetup.fetchBranch, followRef: true },
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({ status: 'succeeded' });
    expect(stages).toContain('fetch-branch');
    expect(stages).not.toContain('configure-branch');
  });

  it('a failed fetch is a stage-tagged fetch-branch failure leaving no debris branch', async () => {
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'doomed-wt'),
      branch: 'pr/999/missing',
      baseRef: null,
      gitSetup: {
        fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/999/head' },
        breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/999' },
      },
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'fetch-branch' });
    expect(git(repoPath, 'branch', '--list', 'pr/999/missing')).toBe('');
    await expect(fs.access(path.join(root, 'doomed-wt'))).rejects.toThrow();
  });

  it('a failed configure-branch rolls back the worktree and the fetched branch', async () => {
    // A stale config lock makes every `git config` write fail while fetch and
    // worktree-add (which never touch the config file) still succeed.
    await fs.writeFile(path.join(repoPath, '.git', 'config.lock'), '');

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'locked-wt'),
      branch: 'pr/7/locked',
      baseRef: null,
      gitSetup: {
        fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/7/head' },
        upstream: { remote: 'origin', mergeRef: 'refs/pull/7/head' },
      },
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'configure-branch' });
    expect(git(repoPath, 'branch', '--list', 'pr/7/locked')).toBe('');
    await expect(fs.access(path.join(root, 'locked-wt'))).rejects.toThrow();
  });
});

describe('worktree creation next to other worktree work in the repository', () => {
  let root: string;
  let repoPath: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-prune-')));
    repoPath = await makeRepo(root, 'repo');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const create = (name: string, git: RegistryGitContext = gitContext) =>
    executeCreateWorktree({
      git,
      repositoryPath: repoPath,
      worktreePath: path.join(root, name),
      branch: name,
      baseRef: 'main',
      onStage: () => undefined,
    });

  /**
   * What `git worktree add` leaves for an instant: it makes the admin directory, and only then
   * locks it against `git worktree prune`.
   */
  async function startAdd(name: string): Promise<string> {
    const admin = path.join(repoPath, '.git', 'worktrees', name);
    await fs.mkdir(admin, { recursive: true });
    return admin;
  }

  it('a creation keeps the admin directory another add has just made', async () => {
    const admin = await startAdd('other');
    expect(await create('wt-a')).toMatchObject({ status: 'succeeded' });
    await expect(fs.access(admin)).resolves.toBeUndefined();
  });

  it('a deletion keeps the admin directory another add has just made', async () => {
    await create('wt-a');
    const admin = await startAdd('other');
    const deleted = await executeDeleteWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'wt-a'),
      deleteBranch: true,
      branchHint: null,
    });
    expect(deleted).toEqual({ status: 'succeeded' });
    await expect(fs.access(admin)).resolves.toBeUndefined();
  });

  it('a locked worktree whose directory is missing causes no prune', async () => {
    await create('wt-a');
    git(repoPath, 'worktree', 'lock', path.join(root, 'wt-a'));
    await fs.rm(path.join(root, 'wt-a'), { recursive: true });
    const admin = await startAdd('other');
    expect(await create('wt-b')).toMatchObject({ status: 'succeeded' });
    await expect(fs.access(admin)).resolves.toBeUndefined();
  });

  it('a deletion clears a deleted sibling whose directory came back without .git', async () => {
    await create('wt-a');
    await create('wt-b');
    await fs.rm(path.join(root, 'wt-b'), { recursive: true });
    await fs.mkdir(path.join(root, 'wt-b'));
    const deleted = await executeDeleteWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'wt-a'),
      deleteBranch: true,
      branchHint: null,
    });
    expect(deleted).toEqual({ status: 'succeeded' });
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).not.toContain('wt-b');
  });

  it.each(['wt-new', 'wt-existing'])(
    'an add of %s whose admin directory an outside prune deleted runs again',
    async (name) => {
      const isNew = name === 'wt-new';
      if (!isNew) git(repoPath, 'branch', name, 'main');
      let adds = 0;
      const context = createRegistryGitContext();
      const pruned: RegistryGitContext = {
        ...context,
        exec: (cwd, options) => {
          const inner = context.exec(cwd, options);
          return {
            ...inner,
            exec: async (args, execOptions) => {
              if (args[0] !== 'worktree' || args[1] !== 'add' || ++adds > 1) {
                return inner.exec(args, execOptions);
              }
              // What git 2.56 leaves when an agent's commit prunes between its mkdir and its lock:
              // the new branch, and this error.
              if (isNew) git(repoPath, 'branch', name, 'main');
              const stderr =
                `fatal: could not open '.git/worktrees/${name}/locked' for writing: ` +
                'No such file or directory\n';
              throw new ExecError('git', args, 128, '', stderr);
            },
          };
        },
      };
      expect(await create(name, pruned)).toMatchObject({
        status: 'succeeded',
        createdWorktree: true,
        createdBranch: isNew,
      });
      expect(adds).toBe(2);
    }
  );

  it('a prune that is needed waits for the adds in flight', async () => {
    await create('stale');
    await fs.rm(path.join(root, 'stale'), { recursive: true });

    const order: string[] = [];
    let addStarted!: () => void;
    const started = new Promise<void>((resolve) => (addStarted = resolve));
    let finishAdd!: () => void;
    const held = new Promise<void>((resolve) => (finishAdd = resolve));
    const context = createRegistryGitContext();
    const observed: RegistryGitContext = {
      ...context,
      exec: (cwd, options) => {
        const inner = context.exec(cwd, options);
        return {
          ...inner,
          exec: async (args, execOptions) => {
            const command = args.slice(0, 2).join(' ');
            if (command === 'worktree prune') order.push('prune');
            if (command === 'worktree add' && args.includes(path.join(root, 'wt-b'))) {
              addStarted();
              await held;
              const result = await inner.exec(args, execOptions);
              order.push('added');
              return result;
            }
            return inner.exec(args, execOptions);
          },
        };
      },
    };

    // The first creation sees no stale entry: its directory only disappears afterwards.
    git(repoPath, 'worktree', 'prune');
    const adding = create('wt-b', observed);
    await started;
    git(repoPath, 'worktree', 'add', path.join(root, 'stale'), 'stale');
    await fs.rm(path.join(root, 'stale'), { recursive: true });

    const recreating = create('stale', observed);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(order).toEqual([]);
    finishAdd();

    expect(await adding).toMatchObject({ status: 'succeeded' });
    expect(await recreating).toMatchObject({ status: 'succeeded' });
    expect(order).toEqual(['added', 'prune']);
  });
});

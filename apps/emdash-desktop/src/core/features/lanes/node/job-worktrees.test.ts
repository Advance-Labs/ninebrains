import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@emdash/shared';
import { Brain, InMemoryBrainStore, type Identity } from '@ninebrains/brain-core';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createJobWorktrees } from './job-worktrees';
import type { LaneProjectsPort, LaneTasksPort } from './lane-ports';

const APP: Identity = { role: 'brain', brainId: 'app' };
const root = realpathSync(mkdtempSync(join(tmpdir(), 'nb-jobwt-')));
const repo = join(root, 'repo');
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Real `git worktree` behind the Task port, so branch names and reaping are checked for real. */
function gitTasks() {
  const paths = new Map<string, string>();
  const port: LaneTasksPort = {
    async createWorktreeTask({ taskId, branchName, baseRef }) {
      const path = join(root, taskId);
      git('worktree', 'add', '-q', '-b', branchName, path, baseRef);
      paths.set(taskId, path);
      return ok(undefined);
    },
    async provision(taskId) {
      const path = paths.get(taskId);
      if (!path) throw new Error(`Task not found: ${taskId}`);
      return ok({ path });
    },
    async deleteTask(_projectId, taskId, { deleteWorktree }) {
      const path = paths.get(taskId);
      if (path && deleteWorktree) git('worktree', 'remove', path);
      paths.delete(taskId);
    },
  };
  return port;
}

function setup(options: { provider?: 'claude' | 'codex'; freeGb?: number; baseRef?: string } = {}) {
  const brain = new Brain({ store: new InMemoryBrainStore() });
  const projects: LaneProjectsPort = {
    get: async () => ({
      projectId: 'p1',
      name: 'p',
      host: 'local',
      baseRef: options.baseRef ?? 'main',
    }),
  };
  const tasks = gitTasks();
  const create = vi.spyOn(tasks, 'createWorktreeTask');
  const worktrees = createJobWorktrees({
    brain,
    projects,
    tasks,
    freeDiskGb: async () => options.freeGb ?? 100,
  });
  let n = 0;
  const assigned = (baseBranch?: string) => {
    const laneId = `lane${++n}`;
    brain.upsertLane(APP, {
      id: laneId,
      projectId: 'p1',
      provider: options.provider ?? 'claude',
      status: 'idle',
    });
    const externalId = `o/r#${Math.random()}`;
    const job = brain.createJob(APP, {
      projectId: 'p1',
      title: 't',
      repo: 'o/r',
      ...(baseBranch ? { baseBranch } : {}),
      source: {
        kind: 'manual',
        externalId,
        url: null,
        trusted: false,
        trustedLabelAt: null,
        trustedContentHash: null,
      },
    });
    return brain.assignJob(APP, job.id, laneId);
  };
  return { brain, worktrees, create, assigned };
}

describe('factory job worktrees', () => {
  it('gives each job its own branch factory/<jobId> and records the landing', async () => {
    const f = setup();
    const [a, b] = [f.assigned(), f.assigned()];
    const first = await f.worktrees.provision(a);
    const second = await f.worktrees.provision(b);
    expect(first.success && first.data.branch).toBe(`factory/${a.id}`);
    expect(second.success && second.data.branch).toBe(`factory/${b.id}`);
    expect(git('worktree', 'list')).toContain(`[factory/${a.id}]`);
    expect(f.brain.getJob(APP, a.id).landing).toMatchObject({
      state: 'branch',
      repo: 'o/r',
      branch: `factory/${a.id}`,
      baseBranch: 'main',
    });
    expect(f.worktrees.onLane(a.laneId!)?.worktreePath).toBe(f.worktrees.pathOf(a.id));

    // A requeued job comes back to the same worktree; nothing is created twice.
    f.create.mockClear();
    const again = await f.worktrees.provision(f.brain.getJob(APP, a.id));
    expect(again.success && first.success && again.data.worktreePath).toBe(
      first.success && first.data.worktreePath
    );
    expect(f.create).not.toHaveBeenCalled();

    await f.worktrees.reap(a.id);
    await f.worktrees.reap(b.id);
    expect(git('worktree', 'list')).not.toContain('factory/');
    expect(f.worktrees.roots()).toEqual([]);
  });

  it('records a remote-qualified project base as the plain branch name', async () => {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const f = setup({ baseRef: 'origin/main' });
    const job = f.assigned();
    expect((await f.worktrees.provision(job)).success).toBe(true);
    expect(f.brain.getJob(APP, job.id).landing?.baseBranch).toBe('main');
    await f.worktrees.reap(job.id);
  });

  it('forks a job on the project base from the ref the project tracks', async () => {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const f = setup({ baseRef: 'origin/main' });
    const [same, other] = [f.assigned('main'), f.assigned('dev')];
    git('branch', '-f', 'dev', 'main');
    for (const job of [same, other]) {
      expect((await f.worktrees.provision(job)).success).toBe(true);
      expect(f.brain.getJob(APP, job.id).landing?.baseBranch).toBe(job.baseBranch);
    }
    expect(f.create.mock.calls.map(([input]) => input.baseRef)).toEqual(['origin/main', 'dev']);
    for (const job of [same, other]) await f.worktrees.reap(job.id);
  });

  it.each([
    [{ provider: 'codex' as const }, 'unsupported_provider'],
    [{ freeGb: 5 }, 'disk_floor'],
  ])('refuses %o', async (options, error) => {
    const f = setup(options);
    expect(await f.worktrees.provision(f.assigned())).toEqual(err(error));
    expect(f.create).not.toHaveBeenCalled();
  });
});

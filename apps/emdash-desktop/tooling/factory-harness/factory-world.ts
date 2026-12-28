/**
 * One fresh stage B factory: the real intake, Brain (on SQLite), budgets, dispatcher, job
 * worktrees, gate runner, K-02 landing and K-03 sync. Faked: GitHub (issues, the REST calls main
 * makes and PR sync, over a local bare repository) and the `claude -p` worker.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ok } from '@emdash/shared';
import { Brain, type Job } from '@ninebrains/brain-core';
import { vi } from 'vitest';
import {
  factoryBudgetsSchema,
  type FactoryBudgets,
  type FactoryIntakeSettings,
} from '@core/features/brain/api/factory-budgets';
import { DEFAULT_FACTORY_STATE } from '@core/features/brain/contributions/settings';
import { openBrainStore } from '@core/features/brain/node/brain-db';
import {
  BrainService,
  USER_IDENTITY,
  type BrainLaneInfo,
} from '@core/features/brain/node/brain-service';
import { FactoryBudgetGate } from '@core/features/brain/node/budgets';
import { startBrainEndpoint } from '@core/features/brain/node/endpoint';
import type { ExecRunResult, ExecRunSpec } from '@core/features/exec-runs/api/node/types';
import { DEFAULT_GATES_SETTINGS } from '@core/features/gates/contributions/settings';
import {
  prepareReviewCheckout,
  readLaneHead,
} from '@core/features/gates/node/capabilities/review-checkout';
import { createMemoryProjectPrefsStore } from '@core/features/gates/node/rigor/project-prefs';
import { RigorResolver } from '@core/features/gates/node/rigor/rigor';
import { GateRunnerService } from '@core/features/gates/node/runner/gate-runner';
import { fakeCapabilities, scriptedGate } from '@core/features/gates/node/runner/test-fixtures';
import { IntakeService } from '@core/features/intake/node/intake-service';
import { createFactoryIssueReader } from '@core/features/issues/api/node/factory-issue-reader';
import { createFactoryLanding } from '@core/features/landing/node/factory-landing';
import { createLandingSync, type PullRequestReads } from '@core/features/landing/node/landing-sync';
import { createJobWorktrees } from '@core/features/lanes/node/job-worktrees';
import type { LaneTasksPort } from '@core/features/lanes/node/lane-ports';
import type { PullRequest } from '@core/services/pull-requests/api';
import { createFactoryReadiness } from '@main/bootstrap/boot/ninebrains/factory-readiness';

export const REPO = 'acme/widgets';
export const PAT = 'github_pat_' + 'a1'.repeat(20);
const PROJECT = 'p1';

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'worker',
      GIT_AUTHOR_EMAIL: 'worker@example.com',
      GIT_COMMITTER_NAME: 'worker',
      GIT_COMMITTER_EMAIL: 'worker@example.com',
    },
  }).trim();

/** Writes files in a repository and commits them. */
export function commit(cwd: string, files: Record<string, string>, message = 'work'): string {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

export interface Run {
  cwd: string;
  job: Job;
  signal?: AbortSignal;
  /** The worker's `complete_job` call. */
  complete(): void;
}
export type Worker = (run: Run) => Promise<void> | void;

const commitAndComplete: Worker = ({ cwd, job, complete }) => {
  commit(cwd, { [`${job.id}.txt`]: 'feature\n' });
  complete();
};

export interface WorldOptions {
  worker?: Worker;
  budgets?: Partial<FactoryBudgets>;
  lanes?: number;
  held?: string[];
  /** Every gate reports it does not apply, so the verdict is unverified. */
  unverified?: boolean;
}

type Actor = string | null | { bot: string };
const actor = (who: Actor) => {
  if (who === null) return null;
  if (typeof who === 'object') return { __typename: 'Bot', login: who.bot };
  return { __typename: 'User', login: who };
};

/** The GitHub issues side, read through the real issues plugin. */
function fakeIssues() {
  type Issue = {
    title: string;
    body: string;
    open: boolean;
    labeled: boolean;
    events: unknown[];
    edits: unknown[];
    lastEdit: { at: number; by: Actor } | null;
  };
  const issues = new Map<number, Issue>();
  const permissions: Record<string, string> = { lucas: 'admin', writer: 'write' };
  let clock = 1_000;
  const tick = () => (clock += 10);
  const iso = (at: number) => new Date(at * 1000).toISOString();
  const url = (n: number) => `https://github.com/${REPO}/issues/${n}`;
  const of = (n: number) => issues.get(n)!;

  const handle = (input: string, init?: { body?: unknown }): Response => {
    const { pathname } = new URL(input);
    const reply = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    if (pathname === '/graphql') {
      const { variables } = JSON.parse(String(init!.body)) as { variables: { number: number } };
      const issue = of(variables.number);
      return reply({
        data: {
          repository: {
            issue: {
              title: issue.title,
              body: issue.body,
              url: url(variables.number),
              lastEditedAt: issue.lastEdit ? iso(issue.lastEdit.at) : null,
              editor: issue.lastEdit ? actor(issue.lastEdit.by) : null,
              userContentEdits: { pageInfo: { hasNextPage: false }, nodes: issue.edits },
              timelineItems: { pageInfo: { hasNextPage: false }, nodes: issue.events },
            },
          },
        },
      });
    }
    const login = /collaborators\/([^/]+)\/permission$/.exec(pathname)?.[1];
    if (login) return reply({ permission: permissions[login] ?? 'none' });
    return reply(
      [...issues]
        .filter(([, issue]) => issue.open && issue.labeled)
        .map(([number, issue]) => ({
          number,
          title: issue.title,
          body: issue.body,
          html_url: url(number),
          state: 'open',
        }))
    );
  };

  return {
    handle,
    permissions,
    open(n: number, body = 'Do the thing.', title = `Issue ${n}`) {
      issues.set(n, {
        title,
        body,
        open: true,
        labeled: false,
        events: [],
        edits: [],
        lastEdit: null,
      });
    },
    label(n: number, by: Actor) {
      of(n).labeled = true;
      of(n).events.push({
        __typename: 'LabeledEvent',
        createdAt: iso(tick()),
        actor: actor(by),
        label: { name: 'factory:ready' },
      });
    },
    editBody(n: number, by: Actor, body: string) {
      const at = tick();
      Object.assign(of(n), { body, lastEdit: { at, by } });
      of(n).edits.push({ createdAt: iso(at), editedAt: iso(at), editor: actor(by) });
    },
    deleteRevisions: (n: number) => (of(n).edits = []),
    rename(n: number, by: Actor, title: string) {
      of(n).title = title;
      of(n).events.push({
        __typename: 'RenamedTitleEvent',
        createdAt: iso(tick()),
        actor: actor(by),
      });
    },
    close: (n: number) => (of(n).open = false),
    unlabel: (n: number) => (of(n).labeled = false),
  };
}

export async function startFactoryWorld(options: WorldOptions = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nb-factory-')));
  const userData = join(root, 'userData');
  const remote = join(root, 'remote.git');
  const project = join(root, 'project');
  /** Someone else's clone: GitHub's side of merges and foreign pushes. */
  const hub = join(root, 'hub');
  for (const dir of ['userData', 'gate-checkouts', 'review-checkouts', 'jobs', 'lane']) {
    mkdirSync(join(root, dir));
  }
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', project);
  commit(project, { 'app.txt': 'base\n', 'lib.js': 'const s = "a b";\n' }, 'base');
  git(project, 'push', '-q', remote, 'main');
  git(root, 'clone', '-q', remote, hub);

  const issues = fakeIssues();
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith('https://api.github.com')) return realFetch(input, init);
    await new Promise((resolve) => setTimeout(resolve, control.issuesDelayMs));
    return issues.handle(String(input), init);
  });

  // GitHub's pull requests, as main's REST calls and PR sync see them.
  const pr = {
    checks: 'PENDING' as 'SUCCESS' | 'FAILURE' | 'PENDING',
    status: 'open' as PullRequest['status'],
    mergeable: 'MERGEABLE' as PullRequest['mergeableStatus'],
    baseCi: 'success' as 'success' | 'failure',
    merged: null as { sha: string; head: string } | null,
    /** The head Lucas approved. A later push dismisses the approval (S0-a, A6). */
    approvedHead: null as string | null,
  };
  const pulls: Array<{ head: string; base: string; body: string; draft: boolean }> = [];
  const calls: Array<{ method: string; url: string }> = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      const method = req.method ?? '';
      calls.push({ method, url });
      res.setHeader('content-type', 'application/json');
      const send = (body: unknown) => res.end(JSON.stringify(body));
      const number = Number(/\/pulls\/(\d+)$/.exec(url)?.[1] ?? 0);
      if (url === '/user') return send({ login: 'nb-bot', id: 7 });
      // The `main` ruleset and immutable releases, replayed for F22. `nb-bot` authored every PR.
      const refuse = (status: number, message: string) => {
        res.statusCode = status;
        send({ message });
      };
      const merging = Number(/\/pulls\/(\d+)\/merge$/.exec(url)?.[1] ?? 0);
      if (merging) {
        const head = git(remote, 'rev-parse', `refs/heads/${pulls[merging - 1]!.head}`);
        return pr.approvedHead === head
          ? send({ merged: true })
          : refuse(405, 'At least 1 approving review is required');
      }
      if (url.endsWith('/reviews')) return refuse(422, 'Can not approve your own pull request');
      if (url.includes('/releases/assets/')) return refuse(422, 'Release is immutable');
      if (url === `/repos/${REPO}`) return send({ permissions: { push: true } });
      if (url === '/graphql') {
        for (const pull of pulls) pull.draft = false;
        return send({ data: {} });
      }
      if (url.endsWith('/check-runs?per_page=100')) {
        return send({ check_runs: [{ status: 'completed', conclusion: pr.baseCi }] });
      }
      if (url.includes('/actions/jobs/')) return res.end('boom: expected 1 got 2');
      if (number) {
        return send({
          node_id: `PR_${number}`,
          merge_commit_sha: pr.merged?.sha,
          merged_at: '2026-12-24T00:00:00Z',
          merged_by: { login: 'zordhalo' },
          head: { sha: pr.merged?.head },
        });
      }
      if (method === 'POST') return send({ number: pulls.push(JSON.parse(raw)) });
      return send([]);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const synced = (number: number): PullRequest => {
    const pull = pulls[number - 1]!;
    const head = git(remote, 'rev-parse', `refs/heads/${pull.head}`);
    return {
      url: `https://github.com/${REPO}/pull/${number}`,
      status: pr.status,
      isDraft: pull.draft,
      headRefOid: head,
      baseRefName: pull.base,
      description: pull.body,
      mergeableStatus: pr.mergeable,
      mergeStateStatus: pr.mergeable === 'CONFLICTING' ? 'DIRTY' : 'CLEAN',
      checks: [
        {
          commitSha: head,
          name: 'unit tests',
          status: pr.checks === 'PENDING' ? 'IN_PROGRESS' : 'COMPLETED',
          conclusion: pr.checks === 'PENDING' ? 'NEUTRAL' : pr.checks,
          detailsUrl: `https://github.com/${REPO}/actions/runs/1/job/99`,
        },
      ],
    } as unknown as PullRequest;
  };
  const numberOf = (url: string) => Number(url.split('/').pop());
  const pullRequests = {
    registerRepository: async () => ({ success: true, data: undefined }),
    syncSingle: async ({ number }: { number: number }) => ({
      success: true,
      data: { pr: synced(number) },
    }),
    syncChecks: async () => ({ success: true, data: { hasRunning: false } }),
    getPullRequestByUrl: async ({ url }: { url: string }) => ({
      success: true,
      data: { pr: synced(numberOf(url)) },
    }),
  } as unknown as PullRequestReads;

  // Task worktrees: real `git worktree` behind the lanes port.
  const tasks: LaneTasksPort = {
    async createWorktreeTask({ taskId, branchName, baseRef }) {
      git(project, 'worktree', 'add', '-q', '-b', branchName, join(root, 'jobs', taskId), baseRef);
      return ok(undefined);
    },
    async provision(taskId) {
      const path = join(root, 'jobs', taskId);
      git(path, 'rev-parse', 'HEAD');
      return ok({ path });
    },
    async deleteTask(_projectId, taskId) {
      const path = join(root, 'jobs', taskId);
      // Like the app's: a Task that never was, or is gone, is a no-op.
      if (existsSync(path)) git(project, 'worktree', 'remove', '--force', path);
    },
  };

  /** The settings the app persists: what survives a restart, with the Brain DB. */
  const statePath = join(root, 'factory-state.json');
  writeFileSync(statePath, JSON.stringify(DEFAULT_FACTORY_STATE));
  const control = {
    worker: options.worker ?? commitAndComplete,
    freeDiskGb: 100,
    present: true,
    /** How long GitHub takes to answer about issues. */
    issuesDelayMs: 0,
    maintainers: ['lucas', 'writer'],
    budgets: factoryBudgetsSchema.parse(options.budgets ?? {}),
  };
  const runs: Array<{ jobId: string; cwd: string }> = [];
  const errors: string[] = [];
  const onError = (context: string, error: unknown) =>
    void errors.push(`${context}: ${String(error)}`);
  const lanes: BrainLaneInfo[] = Array.from({ length: options.lanes ?? 1 }, (_, i) => ({
    laneId: `lane${i + 1}`,
    projectId: PROJECT,
    provider: 'claude',
    taskId: `t${i + 1}`,
    conversationId: `c${i + 1}`,
    asleep: false,
    sessionRunning: false,
    agent: { status: 'completed' },
    worktreePath: join(root, 'lane'),
    mode: 'unattended',
  }));

  async function boot() {
    const opened = openBrainStore(join(userData, 'brain.db'));
    const rigor = new RigorResolver({
      settings: { get: async () => DEFAULT_GATES_SETTINGS },
      prefs: createMemoryProjectPrefsStore({}),
    });
    await rigor.refresh();
    const brain = new Brain({ store: opened.store, resolveGateFloor: rigor.resolveGateFloor });
    const endpoint = await startBrainEndpoint({ brain, onInternalError: () => {} });
    const jobWorktrees = createJobWorktrees({
      brain,
      projects: {
        get: async () => ({ projectId: PROJECT, name: 'p', host: 'local', baseRef: 'main' }),
      },
      tasks,
      freeDiskGb: async () => control.freeDiskGb,
    });
    const landingGit = { dir: join(userData, 'landing'), remoteUrlOf: () => remote };
    const landing = createFactoryLanding({
      brain,
      git: landingGit,
      github: { apiUrl },
      workerHead: (path) => readLaneHead(path),
      checkout: (source, use, sha) =>
        prepareReviewCheckout({
          worktreePath: source,
          commit: sha,
          mirrorWorkingTree: false,
          selfContained: true,
          root: join(root, `${use}-checkouts`),
        }),
      runSetup: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      builderToken: async () => PAT,
      heldSecrets: async () => options.held ?? [],
    });
    const sync = createLandingSync({
      brain,
      git: landingGit,
      github: { apiUrl },
      builderToken: async () => PAT,
      workerObjects: async (jobId) =>
        (await readLaneHead((await jobWorktrees.reopen(jobId))!)).objects,
      pullRequests,
      onError,
    });
    const readiness = createFactoryReadiness();
    const gate = new FactoryBudgetGate({
      brain,
      budgets: async () => control.budgets,
      state: {
        get: async () => JSON.parse(readFileSync(statePath, 'utf8')),
        set: async (next) => writeFileSync(statePath, JSON.stringify(next)),
      },
      freeDiskGb: async () => control.freeDiskGb,
      baseCi: sync.baseCi,
      ready: readiness.ready,
    });
    const gates = ['tests', 'reviewer', 'security-review'].map((id) => ({
      ...scriptedGate(id, [true]),
      ...(options.unverified ? { appliesTo: () => false } : {}),
    }));
    const runner = new GateRunnerService({
      brain,
      rigor,
      lanes: {
        resolve: async (laneId) => {
          const own = jobWorktrees.onLane(laneId);
          return own ? { laneId, browserId: `lane-${laneId}`, ...own } : undefined;
        },
      },
      capabilities: fakeCapabilities(),
      builtInGates: () => gates,
      factory: landing,
      evidenceRoot: join(userData, 'evidence'),
      onError,
    });
    const supervisor = {
      async run(spec: ExecRunSpec, opts?: { signal?: AbortSignal }): Promise<ExecRunResult> {
        const jobId = basename(spec.cwd).replace(/^factory-/, '');
        const job = brain.getJob(USER_IDENTITY, jobId);
        runs.push({ jobId, cwd: spec.cwd });
        const aborted = new Promise<void>((resolve) =>
          opts?.signal?.addEventListener('abort', () => resolve())
        );
        const complete = () =>
          void brain.completeJob({ role: 'lane', laneId: job.laneId!, projectId: PROJECT }, jobId, {
            summary: 'done',
          });
        const work = Promise.resolve(
          control.worker({ cwd: spec.cwd, job, signal: opts?.signal, complete })
        );
        await Promise.race([work, aborted]);
        const reason = opts?.signal?.aborted ? 'cancelled' : 'completed';
        return { ok: reason === 'completed', reason, exitCode: 0 } as ExecRunResult;
      },
      killAll: async () => {},
      clearStop: () => {},
      activeRunIds: [] as string[],
    };
    const service = new BrainService({
      brain,
      endpoint,
      userDataDir: userData,
      brainMcp: { execPath: process.execPath, binPath: '/app/brain-mcp/bin.mjs' },
      lanes: {
        list: () => lanes,
        sendInput: async () => {},
        stop: async () => {},
        setMode: async () => {},
        subscribe: () => () => {},
        refresh: () => {},
      },
      sessions: {
        projects: { get: async () => null },
        tasks,
        conversations: { create: async () => {}, launch: async () => {}, stop: async () => {} },
        persistence: { load: async () => [], save: async () => {} },
        newId: () => 'b1',
        onError,
      },
      supervisor,
      verification: 'external',
      factory: {
        gate,
        confirmPresence: async () => control.present,
        onResume: readiness.onResume,
      },
      jobWorktrees: { ...jobWorktrees, slotDir: join(root, 'slots') },
      onError,
      dispatch: { intervalMs: 200, debounceMs: 1 },
    });
    const intakeSettings: FactoryIntakeSettings = {
      repos: [REPO],
      githubMaintainers: {},
    };
    const intake = new IntakeService({
      brain,
      identity: USER_IDENTITY,
      enabled: true,
      pause: () => gate.load(),
      settings: {
        get: async () => ({
          ...intakeSettings,
          githubMaintainers: { [REPO]: control.maintainers },
        }),
        set: async () => {},
      },
      github: createFactoryIssueReader({
        listAccounts: async () => [{ accountId: 'a', login: 'nb-bot', host: 'github.com' }],
        getToken: async () => ({ success: true, data: PAT }),
      }),
      projectForRepo: async () => ({ id: PROJECT, baseRef: 'main' }),
      confirmPresence: async () => control.present,
      log: { warn: (message, context) => onError(message, JSON.stringify(context)) },
    });
    runner.start();
    service.start();
    readiness.bind({ intake, landing: sync });
    const stopIntake = intake.start();
    const stopSync = sync.start();
    let stopped = false;
    return {
      brain,
      gate,
      service,
      intake,
      sync,
      async stop() {
        if (stopped) return;
        stopped = true;
        stopIntake();
        stopSync();
        // A pass still running would write to the closed Brain.
        await Promise.all([intake.sync(), sync.poll()]);
        await service.dispose();
        runner.stop();
        await endpoint.close();
        opened.close();
      },
    };
  }

  let app = await boot();
  const jobs = () => app.brain.listJobs(USER_IDENTITY, { includeArchived: true });

  return {
    root,
    remote,
    project,
    hub,
    issues,
    pr,
    pulls,
    calls,
    apiUrl,
    control,
    runs,
    errors,
    get app() {
      return app;
    },
    /** What a Resume stores. */
    clearStoredPause: () => writeFileSync(statePath, JSON.stringify(DEFAULT_FACTORY_STATE)),
    jobs,
    job: (id: string) => app.brain.getJob(USER_IDENTITY, id),
    jobOf: (issue: number) =>
      jobs().find((job) => job.source?.externalId === `${REPO}#${issue}`) as Job,
    /** The factory branches GitHub has. */
    pushed: () =>
      git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/factory')
        .split('\n')
        .filter(Boolean),
    /** Labels an issue as the maintainer and syncs it in. */
    async file(issue: number, body?: string, title?: string): Promise<Job> {
      issues.open(issue, body, title);
      issues.label(issue, 'lucas');
      await app.intake.sync();
      return this.jobOf(issue);
    },
    async until(check: () => boolean): Promise<void> {
      await vi.waitFor(
        () => {
          if (check()) return;
          const states = jobs().map((j) => [
            j.state,
            j.reason,
            j.landing?.state,
            j.landing?.reason,
          ]);
          throw new Error(`not yet. ${JSON.stringify(states)} errors: ${errors.join(' | ')}`);
        },
        { timeout: 20_000, interval: 20 }
      );
    },
    /** K-02 is over: the PR is open and the verdict recorded, which comes after it. */
    opened(id: string): Promise<void> {
      return this.until(() => {
        const job = app.brain.getJob(USER_IDENTITY, id);
        return job.state === 'done' && job.landing?.state === 'pr_open';
      });
    },
    /** Quit and launch again: only the Brain DB, the settings and the worktrees survive. */
    async restart(whileDown?: () => void) {
      await app.stop();
      whileDown?.();
      app = await boot();
    },
    async dispose() {
      await app.stop();
      vi.unstubAllGlobals();
      await new Promise((resolve) => server.close(resolve));
      // The gate runner does not await its last evidence write on stop.
      await rm(root, { recursive: true, force: true, maxRetries: 10 });
    },
  };
}

export type FactoryWorld = Awaited<ReturnType<typeof startFactoryWorld>>;

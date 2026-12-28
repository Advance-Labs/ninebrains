/**
 * K-02 end to end: the real gate runner, the real review checkout and the real landing service,
 * against a local bare repository as GitHub's git side and a fake GitHub API.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { GateContext } from '@emdash/gates-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  prepareReviewCheckout,
  readLaneHead,
} from '@core/features/gates/node/capabilities/review-checkout';
import { createRunCommand } from '@core/features/gates/node/capabilities/run-command';
import { defaultBuiltInGates } from '@core/features/gates/node/runner/gate-registry';
import {
  BRAIN,
  createGateFixture,
  fakeCapabilities,
  scriptedGate,
  type GateFixture,
} from '@core/features/gates/node/runner/test-fixtures';
import { createFactoryLanding } from '@core/features/landing/node/factory-landing';
import { openPushRepo } from '@core/features/landing/node/landing-git';

const PAT = 'github_pat_' + 'a1'.repeat(20);
const HELD = 'held-secret-value-123456';
/** Built at run time so this file holds no token shape (push protection). */
const fake = (prefix: string) => prefix + 'Ab1'.repeat(12);

const disposers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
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

/** Rewrites one parent in the worker's commit-graph, which git trusts over the object itself. */
async function forgeParent(repo: string, child: string, parent: string): Promise<void> {
  git(repo, '-c', 'commitGraph.generationVersion=1', 'commit-graph', 'write', '--reachable');
  const path = join(repo, '.git', 'objects', 'info', 'commit-graph');
  const graph = await readFile(path);
  const chunk = (id: string) => {
    for (let at = 8; ; at += 12) {
      if (graph.toString('latin1', at, at + 4) === id) return Number(graph.readBigUInt64BE(at + 4));
    }
  };
  const [oids, data] = [chunk('OIDL'), chunk('CDAT')];
  const indexOf = (sha: string) => {
    for (let i = 0; ; i++) {
      if (graph.toString('hex', oids + i * 20, oids + i * 20 + 20) === sha) return i;
    }
  };
  graph.writeUInt32BE(indexOf(parent), data + indexOf(child) * 36 + 20);
  createHash('sha1')
    .update(graph.subarray(0, -20))
    .digest()
    .copy(graph, graph.length - 20);
  await chmod(path, 0o644);
  await writeFile(path, graph);
}

async function fakeGitHub(login: string, faults: { pulls?: number; repo?: number } = {}) {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      calls.push({ method: req.method ?? '', url, body: raw ? JSON.parse(raw) : null });
      res.setHeader('content-type', 'application/json');
      if (url === '/user') return res.end(JSON.stringify({ login, id: 7 }));
      if (url === '/repos/o/r') {
        res.statusCode = faults.repo ?? 200;
        return res.end(JSON.stringify({ permissions: { push: true } }));
      }
      if (req.method === 'POST' && faults.pulls) {
        res.statusCode = faults.pulls;
        return res.end('{}');
      }
      if (req.method === 'GET') return res.end('[]');
      res.end(JSON.stringify({ number: 41 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  disposers.push(() => new Promise((resolve) => server.close(resolve)));
  return { calls, apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

interface Options {
  login?: string;
  held?: string[];
  title?: string;
  faults?: { pulls?: number; repo?: number };
  /** `pack-objects` stays a moment after its last byte, as it does on a busy machine. */
  slowPackExit?: boolean;
}

async function setup(options: Options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nb-landing-')));
  disposers.push(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);

  const seen: { files: string[]; reviewed: string[]; bases: unknown[] } = {
    files: [],
    reviewed: [],
    bases: [],
  };
  const read = (path: string) => readFile(path, 'utf8').catch(() => '');
  const tests = scriptedGate('tests', [true], async (ctx: GateContext) => {
    seen.files.push(await read(join(ctx.worktreePath, 'app.txt')));
    seen.bases.push(ctx.job.baseRef);
    return { pass: true, evidence: [], feedback: 'ok' };
  });
  const reviewer = scriptedGate('reviewer', [true], async (ctx: GateContext) => {
    const checkout = await ctx.capabilities.prepareReviewCheckout(ctx.job, { signal: ctx.signal });
    seen.reviewed.push(await read(join(checkout.path, 'app.txt')));
    await checkout.dispose();
    return { pass: true, evidence: [], feedback: 'ok' };
  });

  const errors: string[] = [];
  const github = await fakeGitHub(options.login ?? 'nb-bot', options.faults);
  const gitLog = join(root, 'git-argv.log');
  const gitBinary = join(root, 'git-spy.sh');
  const linger = options.slowPackExit
    ? 'case "$*" in *pack-objects*) git "$@" && exec sleep 0.3 ;; esac\n'
    : '';
  await writeFile(
    gitBinary,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${gitLog}'\n${linger}exec git "$@"\n`
  );
  await chmod(gitBinary, 0o755);
  const landingDir = join(root, 'landing');
  const gateRoot = join(root, 'gate-checkouts');
  const reviewRoot = join(root, 'review-checkouts');
  await mkdir(gateRoot);
  await mkdir(reviewRoot);

  const fixture: GateFixture = await createGateFixture();
  disposers.push(() => fixture.dispose());
  const worker = fixture.worktree;
  git(worker, 'init', '-q', '-b', 'main');
  await writeFile(join(worker, 'app.txt'), 'base\n');
  git(worker, 'add', '.');
  git(worker, 'commit', '-qm', 'base');
  git(worker, 'push', '-q', remote, 'main');
  const base = git(worker, 'rev-parse', 'HEAD');

  const landing = createFactoryLanding({
    brain: fixture.brain,
    git: { dir: landingDir, remoteUrlOf: () => remote, gitBinary },
    github: { apiUrl: github.apiUrl },
    workerHead: (worktreePath) => readLaneHead(worktreePath),
    checkout: (source, use, commit) =>
      prepareReviewCheckout({
        worktreePath: source,
        commit,
        mirrorWorkingTree: false,
        selfContained: true,
        root: use === 'gate' ? gateRoot : reviewRoot,
      }),
    runSetup: createRunCommand({
      allowedRoots: () => [gateRoot],
      ninebrainsDataDir: join(root, 'data'),
      projectSettings: () => ({ allowNetwork: true, allowUnsandboxed: true }),
    }),
    builderToken: async () => PAT,
    heldSecrets: async () => options.held ?? [],
  });
  const runner = fixture.makeRunner({
    builtInGates: () => [tests, reviewer, scriptedGate('security-review', [true])],
    factory: landing,
    onError: (context, error) => errors.push(`${context}: ${String(error)}`),
  });

  /** A factory job in `verifying`, with the landing record K-01 writes. */
  const createJob = () => {
    const job = fixture.createJob(
      { gates: [], baseRef: 'HEAD' },
      options.title ?? 'Add the feature',
      {
        repo: 'o/r',
        source: {
          kind: 'manual',
          externalId: 'o/r#1',
          url: 'https://github.com/o/r/issues/1',
          trusted: true,
          trustedLabelAt: null,
          trustedContentHash: null,
        },
      }
    );
    git(worker, 'checkout', '-qb', `factory/${job.id}`);
    fixture.brain.updateLanding(BRAIN, job.id, {
      state: 'branch',
      tier: 'standard',
      repo: 'o/r',
      branch: `factory/${job.id}`,
      baseBranch: 'main',
      prNumber: null,
      prHeadSha: null,
      ci: 'none',
      mergeable: null,
      lastFactoryPushSha: null,
      baseSyncSha: null,
      mergedSha: null,
      mergedHeadSha: null,
      mergedTreeMatches: null,
      mergedBy: null,
      mergedAt: null,
      reason: null,
      updatedAt: 1,
    });
    return fixture.brain.getJob(BRAIN, job.id);
  };
  const commit = async (files: Record<string, string>, message = 'work') => {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(worker, name), content);
    }
    git(worker, 'add', '.');
    git(worker, 'commit', '-qm', message);
    return git(worker, 'rev-parse', 'HEAD');
  };
  const pushed = () => git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/factory');
  const argv = () => read(gitLog);

  return {
    gateRoot,
    root,
    remote,
    worker,
    base,
    fixture,
    runner,
    landing,
    landingDir,
    github,
    errors,
    seen,
    createJob,
    commit,
    pushed,
    argv,
  };
}

describe('K-02 factory landing', () => {
  it('pushes one squash commit of main own, on a base it fetched, and opens a draft PR', async () => {
    const f = await setup();
    const job = f.createJob();
    // The worker points its own tracking ref at a commit of its own: main must not read it.
    await f.commit({ 'leak.txt': fake('ghp_') }, `leak ${fake('ghs_')}`);
    git(f.worker, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await rm(join(f.worker, 'leak.txt'));
    const head = await f.commit({ 'app.txt': 'committed\n' }, `msg ${fake('npm_')}`);
    await writeFile(join(f.worker, 'app.txt'), 'uncommitted\n');
    // A hook and a filter in the worker repository must never run.
    const marker = join(f.root, 'ran');
    await writeFile(join(f.worker, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(join(f.worker, '.git', 'hooks', 'pre-push'), 0o755);
    git(f.worker, 'config', 'filter.x.clean', `touch ${marker}`);
    git(f.worker, 'config', 'core.hooksPath', join(f.worker, '.git', 'hooks'));

    await f.runner.verifyJob(job.id);

    // The gates saw the commit only, against main's base, not the creator's `baseRef`.
    expect(f.seen).toEqual({
      files: ['committed\n'],
      reviewed: ['committed\n'],
      bases: [f.base],
    });
    const done = f.fixture.job(job.id);
    expect(f.errors).toEqual([]);
    expect(done.state).toBe('done');
    expect(done.result?.verification).toMatchObject({ headSha: head, baseSha: f.base });

    const ref = `refs/heads/factory/${job.id}`;
    const sha = git(f.remote, 'rev-parse', ref);
    expect(git(f.remote, 'log', '--format=%H', `main..${ref}`)).toBe(sha);
    expect(git(f.remote, 'rev-parse', `${sha}^`)).toBe(f.base);
    expect(git(f.remote, 'rev-parse', `${sha}^{tree}`)).toBe(
      git(f.worker, 'rev-parse', `${head}^{tree}`)
    );
    expect(git(f.remote, 'log', '-1', '--format=%an|%ae|%cn|%B', sha)).toBe(
      `nb-bot|7+nb-bot@users.noreply.github.com|nb-bot|Add the feature\n\nFactory job ${job.id}`
    );
    // The worker's commits never leave the machine.
    expect(() => git(f.remote, 'cat-file', '-e', head)).toThrow();

    expect(done.landing).toMatchObject({ state: 'pr_open', prNumber: 41, lastFactoryPushSha: sha });
    const created = f.github.calls.find((c) => c.method === 'POST');
    expect(created?.body).toMatchObject({
      draft: true,
      base: 'main',
      head: `factory/${job.id}`,
    });
    expect(String(created?.body?.body)).toMatch(/^## What you need to read in this PR/);
    expect(String(created?.body?.body)).toContain(job.id);
    const argv = await f.argv();
    expect(argv).toContain(`+${sha}:${ref}`);
    expect(argv).not.toContain(PAT);
    await expect(readFile(marker)).rejects.toThrow();
    await expect(readFile(join(f.landingDir, 'askpass.sh'), 'utf8')).resolves.not.toContain(PAT);
  });

  it('lands when index-pack is done before pack-objects has exited', async () => {
    const f = await setup({ slowPackExit: true });
    const job = f.createJob();
    await f.commit({ 'app.txt': 'x\n' });
    await f.runner.verifyJob(job.id);
    expect(f.errors).toEqual([]);
    expect(f.fixture.job(job.id).landing).toMatchObject({ state: 'pr_open', reason: null });
  });

  it('pushes an unverified verdict but leaves it to a human', async () => {
    const f = await setup();
    const job = f.createJob();
    await f.commit({ 'app.txt': 'x\n' });
    const skipped = ['tests', 'reviewer', 'security-review'].map((id) => ({
      ...scriptedGate(id, [true]),
      appliesTo: () => false,
    }));
    const runner = f.fixture.makeRunner({ builtInGates: () => skipped, factory: f.landing });

    await runner.verifyJob(job.id);

    const after = f.fixture.job(job.id);
    expect(after.result?.verification?.status).toBe('unverified');
    expect(after.landing).toMatchObject({ state: 'needs_human', prNumber: 41 });
  });

  it.each(['ghp_', 'ghs_', 'xapp-', 'npm_'])('refuses a planted %s token', async (prefix) => {
    const f = await setup();
    const job = f.createJob();
    await f.commit({ 'app.txt': `const t = '${fake(prefix)}';\n` });
    await f.runner.verifyJob(job.id);
    const after = f.fixture.job(job.id);
    expect(f.pushed()).toBe('');
    expect(after.state).toBe('blocked');
    expect(after.landing?.state).toBe('needs_human');
    expect(after.landing?.reason).toMatch(/Refusing to push/);
    expect(after.landing?.reason).not.toContain(fake(prefix));
    expect(f.github.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('refuses a held secret that only the PR body would carry', async () => {
    const f = await setup({ held: [JSON.stringify({ apiToken: HELD })], title: `Use ${HELD}` });
    const job = f.createJob();
    await f.commit({ 'app.txt': 'clean\n' });
    await f.runner.verifyJob(job.id);
    expect(f.pushed()).toBe('');
    expect(f.fixture.job(job.id).state).toBe('blocked');
  });

  it('does not take task-runner for a key', async () => {
    const f = await setup();
    const job = f.createJob();
    await f.commit({ 'app.txt': 'import x from "task-runner-with-a-long-package-name";\n' });
    await f.runner.verifyJob(job.id);
    expect(f.pushed()).toBe(`refs/heads/factory/${job.id}`);
  });

  it('refuses a credential that is not nb-bot', async () => {
    const f = await setup({ login: 'zordhalo' });
    const job = f.createJob();
    await f.commit({ 'app.txt': 'clean\n' });
    await f.runner.verifyJob(job.id);
    expect(f.pushed()).toBe('');
    expect(f.fixture.job(job.id).state).toBe('blocked');
  });

  it('refuses chained alternates', async () => {
    const f = await setup();
    const objects = join(f.worker, '.git', 'objects');
    await writeFile(join(objects, 'info', 'alternates'), `${join(f.remote, 'objects')}\n`);
    await expect(
      openPushRepo(
        { dir: f.landingDir, remoteUrlOf: () => f.remote },
        { repo: 'o/r', baseBranch: 'main', jobId: 'j', token: PAT, workerObjects: objects }
      )
    ).rejects.toThrow(/alternates/);
  });

  it('refuses a base that is not on the base branch', async () => {
    const f = await setup();
    const own = await f.commit({ 'app.txt': 'mine\n' });
    const repo = await openPushRepo(
      { dir: f.landingDir, remoteUrlOf: () => f.remote },
      {
        repo: 'o/r',
        baseBranch: 'main',
        jobId: 'j',
        token: PAT,
        workerObjects: join(f.worker, '.git', 'objects'),
      }
    );
    await expect(repo.assertOnBase(own)).rejects.toThrow(/not on main/);
    await expect(repo.assertOnBase(f.base)).resolves.toBeUndefined();
  });

  it('hands git the token through askpass', async () => {
    const f = await setup();
    const seen: string[] = [];
    const server = createServer((req, res) => {
      if (req.headers.authorization) seen.push(req.headers.authorization);
      res.writeHead(req.headers.authorization ? 403 : 401, { 'www-authenticate': 'Basic' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    disposers.push(() => new Promise((resolve) => server.close(resolve)));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r.git`;
    await expect(
      openPushRepo(
        { dir: f.landingDir, remoteUrlOf: () => url },
        {
          repo: 'o/r',
          baseBranch: 'main',
          jobId: 'j',
          token: PAT,
          workerObjects: join(f.worker, '.git', 'objects'),
        }
      )
    ).rejects.toThrow();
    expect(seen[0]).toBe(`Basic ${Buffer.from(`x-access-token:${PAT}`).toString('base64')}`);
  });

  it('keeps the record of what it pushed when the PR call fails', async () => {
    const f = await setup({ faults: { pulls: 500 } });
    const job = f.createJob();
    await f.commit({ 'app.txt': 'clean\n' });
    await f.runner.verifyJob(job.id);
    const sha = git(f.remote, 'rev-parse', `refs/heads/factory/${job.id}`);
    expect(f.fixture.job(job.id).landing).toMatchObject({
      state: 'needs_human',
      lastFactoryPushSha: sha,
    });
  });

  it('sends the job back when nothing was committed', async () => {
    const f = await setup();
    const job = f.createJob();
    await writeFile(join(f.worker, 'app.txt'), 'uncommitted\n');
    await f.runner.verifyJob(job.id);
    const after = f.fixture.job(job.id);
    expect(f.pushed()).toBe('');
    expect(after).toMatchObject({ state: 'running', attempts: 1 });
    expect(after.result?.verification?.status).toBe('failed');
    expect(f.seen.files).toEqual([]);
  });

  const openRepo = (f: Awaited<ReturnType<typeof setup>>) =>
    openPushRepo(
      { dir: f.landingDir, remoteUrlOf: () => f.remote },
      {
        repo: 'o/r',
        baseBranch: 'main',
        jobId: 'j',
        token: PAT,
        workerObjects: join(f.worker, '.git', 'objects'),
      }
    );

  it('is not fooled by a forged commit-graph in the worker repository', async () => {
    const f = await setup();
    // main: base <- middle <- tip. The worker commits on base, then claims middle descends from it.
    const middle = await f.commit({ 'app.txt': 'middle\n' });
    await f.commit({ 'app.txt': 'tip\n' });
    git(f.worker, 'push', '-q', f.remote, 'HEAD:main');
    git(f.worker, 'checkout', '-q', '-b', 'side', f.base);
    const own = await f.commit({ 'side.txt': 'mine\n' });
    await forgeParent(f.worker, middle, own);

    const repo = await openRepo(f);
    await expect(repo.assertOnBase(own)).rejects.toThrow(/not on main/);
    const merged = await repo.mergeBase(own);
    expect(merged).toBe(f.base);
  });

  it('never pushes worker bytes that do not hash to their name', async () => {
    const f = await setup();
    const head = await f.commit({ 'app.txt': 'honest\n' });
    const blob = git(f.worker, 'rev-parse', `${head}:app.txt`);
    const loose = join(f.worker, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    await chmod(loose, 0o644);
    await writeFile(loose, deflateSync('blob 7\0forged\n'));
    const repo = await openRepo(f);
    await expect(
      repo.squash({ headSha: head, baseSha: f.base, message: 'm', name: 'n', email: 'e@x' })
    ).rejects.toThrow();
  });

  it('reports a PAT that does not cover the repo as absent', async () => {
    const f = await setup({ faults: { repo: 404 } });
    f.createJob();
    await expect(f.landing.status()).resolves.toEqual({
      success: true,
      data: { repos: [{ repo: 'o/r', builderCredentialPresent: false }] },
    });
  });

  it('reports the builder credential per repo', async () => {
    const f = await setup();
    f.createJob();
    await expect(f.landing.status()).resolves.toEqual({
      success: true,
      data: { repos: [{ repo: 'o/r', builderCredentialPresent: true }] },
    });
  });

  it('runs the real tests gate with dependencies the base setup installed', async () => {
    const f = await setup();
    // The base branch ignores its dependency and says how to install it.
    const config = { scripts: { setup: 'mkdir -p vendor && echo ok > vendor/dep' } };
    await f.commit({ '.gitignore': 'vendor\n', '.emdash.json': JSON.stringify(config) });
    git(f.worker, 'push', '-q', f.remote, 'HEAD:main');
    const job = f.createJob();
    // The worker's own setup and its own copy of the dependency must not be used.
    await mkdir(join(f.worker, 'vendor'));
    await writeFile(join(f.worker, 'vendor', 'dep'), 'forged\n');
    const own = { scripts: { setup: 'exit 1' } };
    await f.commit({ '.emdash.json': JSON.stringify(own), 'app.txt': 'committed\n' });
    const runCommand = createRunCommand({
      allowedRoots: () => [f.gateRoot],
      ninebrainsDataDir: join(f.root, 'data'),
      projectSettings: () => ({ allowUnsandboxed: true }),
    });
    const runner = f.fixture.makeRunner({
      builtInGates: () => [
        ...defaultBuiltInGates({
          testCommand: 'grep -qx ok vendor/dep && grep -qx committed app.txt && git log -1',
        }).filter((gate) => gate.id === 'tests'),
        scriptedGate('reviewer', [true]),
        scriptedGate('security-review', [true]),
      ],
      capabilities: fakeCapabilities({ runCommand }),
      factory: f.landing,
    });

    await runner.verifyJob(job.id);

    const after = f.fixture.job(job.id);
    expect(after.result?.verification?.status).toBe('passed');
    expect(f.pushed()).toBe(`refs/heads/factory/${job.id}`);
  });

  it('gives the gates the real base objects, not ones the worker forged', async () => {
    const f = await setup();
    await f.commit({ 'spec.txt': 'real\n' });
    git(f.worker, 'push', '-q', f.remote, 'HEAD:main');
    const job = f.createJob();
    const head = await f.commit({ 'app.txt': 'committed\n' });
    const blob = git(f.worker, 'rev-parse', `${head}:spec.txt`);
    const loose = join(f.worker, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    await chmod(loose, 0o644);
    await writeFile(loose, deflateSync('blob 7\0forged\n'));
    const seen: string[] = [];
    const spy = scriptedGate('tests', [true], async (ctx: GateContext) => {
      seen.push(await readFile(join(ctx.worktreePath, 'spec.txt'), 'utf8'));
      return { pass: true, evidence: [], feedback: 'ok' };
    });

    await f.fixture.makeRunner({ builtInGates: () => [spy], factory: f.landing }).verifyJob(job.id);

    expect(seen).toEqual(['real\n']);
  });
});

/**
 * GitHub issue intake (J-03): the only place a GitHub source's trust is decided. Every sync reads
 * the labeled issues, applies the trust rule, and writes the result through the Brain, which keeps
 * an untrusted job `proposed`.
 */
import type { IssueHistory } from '@emdash/plugins/issues';
import { err, ok, type Result } from '@emdash/shared';
import {
  HELD_STATES,
  type Brain,
  type Identity,
  type Job,
  type JobSource,
} from '@ninebrains/brain-core';
import {
  factoryIntakeSettingsSchema,
  type FactoryIntakeSettings,
} from '@core/features/brain/api/factory-budgets';
import type { FactoryIssueReader } from '@core/features/issues/api/node/factory-issue-reader';
import { SPEC_CHANGED } from '@core/features/landing/api';
import { bareRefName } from '@core/primitives/git/api/utils';
import type { IntakeError } from '../api';
import type { HostProposals } from './host-proposals';
import { contentHash, isBotLogin, jobContent, TRUST_LABEL, trustOf } from './trust';

export const SYNC_INTERVAL_MS = 2 * 60_000;

const REPO = /^[\w.-]+\/[\w.-]+$/;

export type IntakeDependencies = {
  brain: Brain;
  /** The app's user identity: intake's jobs are the user's. */
  identity: Identity;
  /** `FACTORY_ENABLED`. */
  enabled: boolean;
  /** `paused`: the factory's Pause, the dispatcher's or STOP. `at`: when the factory's last changed. */
  pause(): Promise<{ paused: boolean; at: number | null }>;
  /** Not reachable through the app-settings wire: only `saveSettings` writes it (R5-4). */
  settings: {
    get(): Promise<FactoryIntakeSettings>;
    set(settings: FactoryIntakeSettings): Promise<void>;
  };
  github: FactoryIssueReader;
  /** `baseRef` as the project stores it, such as `origin/main`. */
  projectForRepo(repo: string): Promise<{ id: string; baseRef: string | null } | null>;
  confirmPresence(reason: string): Promise<boolean>;
  /** The proposals of the factory host attached now (J-05). Undefined without one. */
  hostProposals?(): Pick<HostProposals, 'sync' | 'confirmStart' | 'settleStarted'> | undefined;
  log: { warn(message: string, context?: Record<string, unknown>): void };
};

type Failure = Result<never, IntakeError>;
const fail = (type: IntakeError['type'], message: string): Failure => err({ type, message });

const isUnstarted = (job: Job) =>
  (job.state === 'proposed' || job.state === 'ready') && !job.landing;

export class IntakeService {
  private syncing: Promise<void> | undefined;
  /** Repository → `at` of the Pause record its last good pass began under. */
  private readonly current = new Map<string, number | null>();

  constructor(private readonly deps: IntakeDependencies) {}

  /** Syncs now and every two minutes. Returns the stop function. */
  start(): () => void {
    if (!this.deps.enabled) return () => {};
    void this.sync();
    const timer = setInterval(() => void this.sync(), SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }

  /** One pass over the configured repositories. Concurrent calls share it. */
  sync(): Promise<void> {
    if (!this.deps.enabled) return Promise.resolve();
    this.syncing ??= this.syncAll().finally(() => (this.syncing = undefined));
    return this.syncing;
  }

  /** A pass that begins now: one already running may have begun before the Resume. */
  async syncAfterResume(): Promise<void> {
    await this.syncing;
    await this.sync();
  }

  /**
   * Whether the job's issue was read since the Pause record of `pausedAt` was written and since the
   * app started. Until then a closed, unlabeled or edited issue may still look approved.
   */
  isCurrent(job: Pick<Job, 'source'>, pausedAt: number | null): boolean {
    if (job.source?.kind !== 'github-issue') return true;
    const [repo = ''] = job.source.externalId.split('#');
    return this.current.has(repo) && this.current.get(repo) === pausedAt;
  }

  async settings(): Promise<Result<FactoryIntakeSettings, IntakeError>> {
    return ok(await this.deps.settings.get());
  }

  async saveSettings(
    input: FactoryIntakeSettings
  ): Promise<Result<FactoryIntakeSettings, IntakeError>> {
    const parsed = factoryIntakeSettingsSchema.safeParse(input);
    if (!parsed.success || !parsed.data.repos.every((repo) => REPO.test(repo))) {
      return fail('invalid', 'Repositories are owner/name, and bots cannot be maintainers.');
    }
    const current = await this.deps.settings.get();
    if (JSON.stringify(current) === JSON.stringify(parsed.data)) return ok(current);
    if (!(await this.deps.confirmPresence('change which repositories and maintainers it trusts'))) {
      return fail('presence', 'Confirm it is you to change the factory settings.');
    }
    const next = structuredClone(parsed.data);
    for (const repo of next.repos) {
      if (next.githubMaintainers[repo]) continue;
      const admins = await this.deps.github.admins(repo);
      next.githubMaintainers[repo] = admins.success
        ? admins.data.filter((login) => !isBotLogin(login))
        : [];
    }
    await this.deps.settings.set(next);
    return ok(next);
  }

  /** What the user reads before Start. */
  async proposal({ jobId }: { jobId: string }): Promise<Result<{ body: string }, IntakeError>> {
    const job = this.deps.brain
      .listJobs(this.deps.identity, { states: ['proposed'] })
      .find((j) => j.id === jobId && j.source?.trusted === false);
    return job ? ok({ body: job.body }) : fail('changed', 'This job is no longer a proposal.');
  }

  /** The user's Start on a proposed job: they vouch for exactly the content they were shown. */
  async startProposal(input: { jobId: string; body: string }): Promise<Result<void, IntakeError>> {
    const { brain, identity, github } = this.deps;
    const proposal = () =>
      brain
        .listJobs(identity, { states: ['proposed'] })
        .find((job) => job.id === input.jobId && job.body === input.body);
    const job = proposal();
    if (!job?.source || job.source.trusted) {
      return fail('changed', 'This proposal changed. Read it again.');
    }
    let hash = contentHash(job);
    if (job.source.kind === 'github-issue') {
      const [repo = '', number = ''] = job.source.externalId.split('#');
      const issue = await github.history(repo, `#${number}`);
      if (!issue.success) return fail('github', issue.error.message);
      const now = jobContent(issue.data);
      if (now.title !== job.title || now.body !== job.body) {
        return fail('changed', 'The issue changed on GitHub. Read it again after the next sync.');
      }
      hash = contentHash(issue.data);
    }
    const reason = `start the proposed job "${job.title}"`;
    // Of a host proposal too it is one question, which also covers `proposals.consume`.
    const host =
      job.source.kind === 'linear-issue' || job.source.kind === 'monitor'
        ? this.deps.hostProposals?.()
        : undefined;
    const present = host
      ? await host.confirmStart(job.source, reason)
      : await this.deps.confirmPresence(reason);
    if (!present) {
      return fail('presence', 'Confirm it is you to start this job.');
    }
    const fresh = proposal();
    if (!fresh?.source) return fail('changed', 'This proposal changed. Read it again.');
    brain.updateSourceJob(identity, fresh.id, {
      source: { ...fresh.source, trusted: true, trustedLabelAt: null, trustedContentHash: hash },
      reason: null,
    });
    void host?.settleStarted();
    return ok(undefined);
  }

  private async syncAll(): Promise<void> {
    const { paused, at } = await this.deps.pause();
    if (paused) {
      // From here on nothing is seen, whichever of the Pauses it is.
      this.current.clear();
      return;
    }
    // Not awaited: a host that is away must not hold up GitHub, or a Resume.
    void this.deps.hostProposals?.()?.sync();
    const { repos, githubMaintainers } = await this.deps.settings.get();
    for (const configured of repos) {
      const repo = configured.toLowerCase();
      try {
        const read = await this.syncRepo(repo, githubMaintainers[configured] ?? []);
        if (read) this.current.set(repo, at);
      } catch (error) {
        this.deps.log.warn('factory intake sync failed', { repo, error: String(error) });
      }
    }
  }

  /** False when the repository was not read. */
  private async syncRepo(repo: string, maintainers: string[]): Promise<boolean> {
    const { brain, identity, github } = this.deps;
    const project = await this.deps.projectForRepo(repo);
    if (!project) {
      this.deps.log.warn('factory intake: no open project for this repository', { repo });
      return false;
    }
    const { id: projectId } = project;
    const listed = unwrap(await github.listByLabel(repo, TRUST_LABEL));
    const open = new Set(listed.map((issue) => `${repo}${issue.identifier}`));
    const listedLogins = new Set(maintainers.map((login) => login.toLowerCase()));
    const permissions = new Map<string, boolean>();

    // A listed login counts only while GitHub reports it as admin (R5-4), read once per sync.
    const isAdmin = async (login: string): Promise<boolean> => {
      let admin = permissions.get(login);
      if (admin === undefined) {
        const permission = unwrap(await github.permission(repo, login));
        // A13 fallback: a PAT that cannot read permissions trusts only the repo owner.
        admin = permission === 'forbidden' ? login === repo.split('/')[0] : permission === 'admin';
        permissions.set(login, admin);
      }
      return admin;
    };

    for (const { identifier } of listed) {
      const issue = unwrap(await github.history(repo, identifier));
      const trustedLogins = new Set<string>();
      for (const actor of [...issue.labels, ...issue.edits].map((event) => event.actor)) {
        const login = actor?.toLowerCase();
        if (login && listedLogins.has(login) && !isBotLogin(login) && (await isAdmin(login))) {
          trustedLogins.add(login);
        }
      }
      // No awaits from here to the write, so the job cannot move underneath it.
      // One issue the Brain refuses must not stop the demotions and the archive pass after it.
      try {
        this.apply(project, repo, `${repo}${identifier}`, issue, (login) =>
          trustedLogins.has(login?.toLowerCase() ?? '')
        );
      } catch (error) {
        this.deps.log.warn('factory intake: issue failed', {
          repo,
          identifier,
          error: String(error),
        });
      }
    }

    for (const job of brain.listJobs(identity, { projectId })) {
      const { source } = job;
      if (source?.kind !== 'github-issue' || !source.externalId.startsWith(`${repo}#`)) continue;
      if (!open.has(source.externalId) && isUnstarted(job)) brain.archiveJob(identity, job.id);
    }
    return true;
  }

  private apply(
    { id: projectId, baseRef }: { id: string; baseRef: string | null },
    repo: string,
    externalId: string,
    issue: IssueHistory,
    isMaintainer: (login: string | null) => boolean
  ): void {
    const { brain, identity } = this.deps;
    const job = brain
      .listJobs(identity, { projectId })
      .find((j) => j.source?.kind === 'github-issue' && j.source.externalId === externalId);
    const trust = trustOf(issue, isMaintainer, job?.source);
    const source: JobSource = {
      kind: 'github-issue',
      externalId,
      url: issue.url,
      trusted: trust !== null,
      trustedLabelAt: trust?.trustedLabelAt ?? null,
      trustedContentHash: trust?.trustedContentHash ?? null,
    };
    const content = jobContent(issue);
    if (!job) {
      // The branch as GitHub names it, for the base CI check and the PR.
      const base = baseRef ? { baseBranch: bareRefName(baseRef) } : {};
      brain.createJob(identity, { projectId, repo, source, ...base, ...content });
      return;
    }
    const previous = job.source!;
    const lostTrust = previous.trusted && !source.trusted;
    // The body of a job that has started is replaced only by a trusted edit.
    const replace = isUnstarted(job) || source.trusted;
    const unchanged =
      previous.trusted === source.trusted &&
      previous.trustedLabelAt === source.trustedLabelAt &&
      previous.trustedContentHash === source.trustedContentHash &&
      (!replace || (job.title === content.title && job.body === content.body));
    if (unchanged) return;
    brain.updateSourceJob(identity, job.id, {
      source,
      ...(replace ? content : {}),
      ...(lostTrust ? { reason: SPEC_CHANGED } : {}),
      // A blocked job keeps its reason: the user still has to requeue it.
      ...(source.trusted && isUnstarted(job) ? { reason: null } : {}),
    });
    if (lostTrust && HELD_STATES.includes(job.state)) {
      brain.blockJob(identity, job.id, SPEC_CHANGED);
    }
    // A done job cannot be blocked: its open PR goes to the user instead, with a digest line.
    const { landing } = job;
    if (
      lostTrust &&
      job.state === 'done' &&
      landing &&
      !['landed', 'closed'].includes(landing.state)
    ) {
      brain.updateLanding(identity, job.id, {
        ...landing,
        state: 'needs_human',
        reason: SPEC_CHANGED,
        updatedAt: Date.now(),
      });
    }
  }
}

/** A failed read ends the repository's pass: nothing is demoted or archived on missing data. */
function unwrap<T>(result: Result<T, { message: string }>): T {
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

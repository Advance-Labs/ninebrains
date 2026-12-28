/**
 * The host monitor's proposals as jobs (J-05, R4-9). Each open one becomes a `proposed` job with an
 * untrusted source, whatever it says; only the user's Start changes that. The host's copy is marked
 * consumed once Start was confirmed here.
 */
import type { Proposal } from '@emdash/core/runtimes/factory/api';
import type { Brain, Identity, Job, JobSource } from '@ninebrains/brain-core';
import { bareRefName } from '@core/primitives/git/api/utils';
import type { HostConnection } from './host-pause';
import { jobContent } from './trust';

export interface HostProposalsDeps {
  host: HostConnection;
  brain: Brain;
  identity: Identity;
  /** The configured intake repositories, `owner/name`. */
  repos(): Promise<string[]>;
  projectForRepo(repo: string): Promise<{ id: string; baseRef: string | null } | null>;
  log: { warn(message: string, context?: Record<string, unknown>): void };
}

type Source = Pick<JobSource, 'kind' | 'externalId'>;
const keyOf = ({ kind, externalId }: Source) => `${kind}:${externalId}`;

export class HostProposals {
  /**
   * Sources whose Start was confirmed here, with the API that needs no second question.
   * ponytail: in memory. If the app quits before the host is told, the proposal stays open there;
   * its job keeps it from being proposed again.
   */
  private readonly confirmed = new Map<string, HostConnection['api']>();
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly deps: HostProposalsDeps) {}

  /** Takes the open proposals and settles the started ones. Never rejects. */
  sync(): Promise<void> {
    return this.queue(true);
  }

  /** Presence for the Start of a host proposal's job. */
  async confirmStart(source: Source, reason: string): Promise<boolean> {
    const confirmed = await this.deps.host.confirm(reason);
    if (confirmed) this.confirmed.set(keyOf(source), confirmed.api);
    return confirmed !== null;
  }

  /** Tells the host which proposals were started. Never rejects. */
  settleStarted(): Promise<void> {
    return this.queue(false);
  }

  /** One pass at a time, each with its own read of the host's list. */
  private queue(take: boolean): Promise<void> {
    this.last = this.last
      .then(() => this.pass(take))
      .catch((error: unknown) => {
        this.deps.log.warn('factory host proposals not read', { error: String(error) });
      });
    return this.last;
  }

  private async pass(take: boolean): Promise<void> {
    const listed = await this.deps.host.api.proposals.list();
    if (!listed.success) throw new Error(listed.error.type);
    for (const proposal of listed.data) {
      if (proposal.state !== 'open') continue;
      try {
        const job = this.jobFor(proposal.jobSource);
        if (job) await this.settle(proposal, job);
        else if (take) await this.take(proposal);
      } catch (error) {
        const context = { proposal: proposal.id, error: String(error) };
        this.deps.log.warn('factory host proposal failed', context);
      }
    }
  }

  /** In any project, and archived ones too: a proposal the user dropped does not come back. */
  private jobFor(source: Source): Job | undefined {
    return this.deps.brain
      .listJobs(this.deps.identity, { includeArchived: true })
      .find((job) => job.source && keyOf(job.source) === keyOf(source));
  }

  private async settle(proposal: Proposal, job: Job): Promise<void> {
    const key = keyOf(proposal.jobSource);
    const api = this.confirmed.get(key);
    if (!api || !job.source?.trusted) return;
    const result = await api.proposals.consume({ id: proposal.id });
    if (!result.success) throw new Error(result.error.type);
    this.confirmed.delete(key);
  }

  private async take(proposal: Proposal): Promise<void> {
    const target = await this.targetOf(proposal);
    if (!target) {
      this.deps.log.warn('factory host proposal: no open project for it', {
        proposal: proposal.id,
      });
      return;
    }
    const { repo, project } = target;
    const url = webUrl(proposal.url);
    const { title, body } = jobContent({ ...proposal, url: url ?? keyOf(proposal.jobSource) });
    this.deps.brain.createJob(this.deps.identity, {
      projectId: project.id,
      repo,
      ...(project.baseRef ? { baseBranch: bareRefName(project.baseRef) } : {}),
      source: {
        kind: proposal.jobSource.kind,
        externalId: proposal.jobSource.externalId,
        url,
        trusted: false,
        trustedLabelAt: null,
        trustedContentHash: null,
      },
      title,
      // The proposal names no repository, so the user reads where it would run before Start.
      body: `${body}\n\nRepository: ${repo}`,
    });
  }

  /**
   * A GitHub proposal belongs to its own repository, if that is configured.
   * ponytail: any other goes to the first configured repository with an open project. Map Linear
   * teams to repositories once more than one repository takes Linear work.
   */
  private async targetOf({ url }: Proposal) {
    const named = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)/i.exec(url ?? '')?.[1]?.toLowerCase();
    for (const configured of await this.deps.repos()) {
      const repo = configured.toLowerCase();
      if (named && named !== repo) continue;
      const project = await this.deps.projectForRepo(repo);
      if (project) return { repo, project };
    }
    return null;
  }
}

/** The link stands outside the body's fence, so it is one encoded `https:` URL or nothing. */
function webUrl(url: string | null): string | null {
  const parsed = url === null ? null : URL.parse(url);
  return parsed?.protocol === 'https:' ? parsed.href : null;
}

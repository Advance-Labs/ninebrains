/**
 * Owner: P-05. A suggested reply becomes a `draft` escalation, which is its only record (R3-9). Its
 * target comes from the source event, never from the model (SEC-53). `send` is the only code on the
 * host that posts anything, and only for an answered `send` verdict of the runtime (SEC-54).
 */
import { err, ok, type Result } from '@emdash/shared';
import { canonicalJson } from '../../api/canonical';
import { bindingHash, type BoundPayload, type Escalation } from '../../api/escalations';
import type { FactoryEvent } from '../../api/events';
import type { MonitorConfig } from '../../api/monitor';
import type { GitHubAppTokenMinter, SecretStore, TriageModel, Verdict } from '../../api/ports';
import type {
  DraftService,
  EscalationService,
  FleetService,
  MonitorService,
  ServiceDeps,
} from '../../api/services';
import { requestJson } from '../monitor/source';
import { describeFlags } from './flags';
import { preparePost, type DraftTarget } from './post';

const MONITOR = { role: 'monitor', deviceId: null } as const;
const QUOTE = 600;

type Draft = Escalation & { bound: Extract<BoundPayload, { type: 'draft' }> };
const isDraft = (e: Escalation): e is Draft => e.bound.type === 'draft';

export type SendRefusal =
  | 'no_verdict'
  | 'stopping'
  | 'expired'
  | 'changed'
  | 'already_sent'
  | 'not_allowed'
  | 'no_credential'
  | 'failed';

/** What the digest says when an approved reply did not go out. */
const NOT_SENT: Record<Exclude<SendRefusal, 'no_verdict' | 'stopping'>, string> = {
  expired: 'the approval expired before the host could act on it',
  changed: 'the stored reply is not the one that was approved',
  already_sent: 'a send for this message is already in the audit log. Check the thread',
  not_allowed: 'sending is off for this source',
  no_credential: 'the host has no usable credential for this source',
  failed: 'the service did not confirm it. Check the thread before you reply by hand',
};
const ROLLED_BACK = 'a rollback of the host expired it';

/** Same source, container and thread, or null when there is no thread a reply could go to. */
function targetOf({ source, container, thread }: FactoryEvent): DraftTarget | null {
  const shape = { github: /^[1-9]\d*$/, slack: /^\d+\.\d+$/, linear: /^[\w-]+$/ }[source];
  return thread !== null && shape.test(thread) ? { source, container, thread } : null;
}

/** The container is one Lucas configured, and the source may send. */
function allowed({ source, container }: DraftTarget, config: MonitorConfig | undefined): boolean {
  if (!config?.[source]?.sendAllowed) return false;
  switch (source) {
    case 'github': {
      const owner = /^([\w-]+)\/[\w.-]+$/.exec(container)?.[1]?.toLowerCase();
      return config.github!.orgs.some((org) => org.toLowerCase() === owner);
    }
    case 'linear':
      return config.linear!.teams.includes(container);
    case 'slack':
      // DMs to the bot are always a source; no config names them.
      return container.startsWith('D') || config.slack!.channels.includes(container);
  }
}

const where = ({ source, container, thread }: DraftTarget) =>
  source === 'github' ? `${container}#${thread}` : `${source} ${container}`;

export interface HostDraftService extends DraftService {
  /** Acts on one `send` verdict and settles it. Refuses anything the runtime did not record. */
  send(verdict: Verdict): Promise<Result<void, SendRefusal>>;
}

export function createDrafts(
  deps: ServiceDeps & {
    escalations: EscalationService;
    fleet: FleetService;
    secrets: SecretStore;
    tokenMinter: GitHubAppTokenMinter;
    triage: TriageModel;
    monitor: MonitorService;
  },
  { fetch: request = fetch }: { fetch?: typeof fetch } = {}
): HostDraftService {
  const { clock, audit, escalations, fleet, secrets, tokenMinter, monitor } = deps;
  let closed = false;
  // One step at a time, so a new draft on a thread cannot replace one that is being sent.
  let last: Promise<unknown> = Promise.resolve();
  function queue<T>(step: () => Promise<T>): Promise<T> {
    const result = last.then(step);
    last = result.catch(() => {});
    return result;
  }

  const drafts = () => escalations.list().filter(isDraft);
  const find = (id: string) => drafts().find((e) => e.id === id);

  /** Fails closed: an audit log that cannot be asked allows no send. */
  function wasSent(eventId: string): boolean {
    if (!audit.wasSent) throw new Error('this audit log cannot be read');
    return audit.wasSent(eventId);
  }

  async function publish(event: FactoryEvent, text: string): Promise<boolean> {
    const target = targetOf(event);
    if (!target || !text.trim()) return false;
    await monitor.ready?.();
    if (!allowed(target, monitor.config?.())) return false;
    // A crash can hand over the same event again; triage may word it differently this time.
    if (wasSent(event.id) || drafts().some((e) => e.bound.eventId === event.id)) return true;
    const result = await escalations.publish(MONITOR, {
      kind: 'draft',
      title: `Reply to ${where(target)}`.slice(0, 80),
      body: `Goes to \`${where(target)}\` as the Sentinel bot.${describeFlags(text)}`,
      untrustedText: event.untrustedText.slice(0, 4000) || null,
      subject: {
        projectId: null,
        taskId: null,
        jobId: null,
        conversationId: null,
        url: event.url,
      },
      bound: { type: 'draft', eventId: event.id, target, text },
      recommended: null,
      dedupeKey: `draft:thread:${target.source}:${target.container}:${target.thread}`,
    });
    return result.success;
  }

  /** The checks that need no await. They run again right before the request goes out. */
  function refusal(verdict: Verdict): SendRefusal | null {
    if (closed) return 'stopping';
    const e = find(verdict.id);
    const own = escalations.verdicts(null).find(({ id }) => id === verdict.id);
    if (e?.state !== 'answered' || e.answer?.choiceId !== 'send') return 'no_verdict';
    if (!own?.binding || own.choiceId !== 'send' || !verdict.binding) return 'no_verdict';
    if (canonicalJson(verdict.binding) !== canonicalJson(own.binding)) return 'no_verdict';
    if (own.binding.bindingHash !== e.bindingHash || own.binding.revision !== e.revision) {
      return 'changed';
    }
    if (clock.now() >= e.expiresAt) return 'expired';
    if (!allowed(e.bound.target, monitor.config?.())) return 'not_allowed';
    return wasSent(e.bound.eventId) ? 'already_sent' : null;
  }

  async function deliver(verdict: Verdict): Promise<SendRefusal | null> {
    await monitor.ready?.(); // right after a start the send identities are not checked yet
    const early = refusal(verdict);
    if (early) return early;
    const { bound, bindingHash: approved, answer } = find(verdict.id)!;
    if ((await bindingHash(bound)) !== approved) return 'changed';

    const post = await preparePost(bound.target, bound.text, { secrets, tokenMinter });
    if (!post) return 'no_credential';
    const late = refusal(verdict);
    if (late) return late;
    // Logged before the request: after a crash in between, silence is better than a second reply.
    audit.append({
      at: clock.now(),
      type: 'send',
      deviceId: answer!.deviceId,
      requestId: verdict.id,
      bindingHash: approved,
      detail: canonicalJson({
        endpoint: `POST ${post.url}`,
        eventId: bound.eventId,
        target: bound.target,
      }),
    });
    try {
      const reply = await requestJson(request, post.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...post.headers },
        body: JSON.stringify(post.body),
        signal: new AbortController().signal, // has its own timeout; a stop waits for it
      });
      return post.accepted(reply.status, reply.body) ? null : 'failed';
    } catch {
      return 'failed';
    }
  }

  function digestNotSent({ id, bound, title, dedupeKey, subject }: Draft, why: string): void {
    fleet.addDigest({
      source: bound.target.source,
      kind: 'draft',
      subjectKey: dedupeKey.slice('draft:'.length),
      count: 1,
      title,
      summary: `Not sent: ${why}.`,
      quote: bound.text.slice(0, QUOTE),
      url: subject.url,
      escalationId: id,
      eventId: bound.eventId,
    });
  }

  async function send(verdict: Verdict): Promise<Result<void, SendRefusal>> {
    const refused = await deliver(verdict);
    if (refused === 'no_verdict' || refused === 'stopping') return err(refused);
    if (refused) digestNotSent(find(verdict.id)!, NOT_SENT[refused]);
    const outcome = !refused ? 'applied' : refused === 'expired' ? 'expired' : 'stale';
    if (!escalations.settle(null, verdict.id, outcome).success) {
      // A rollback expired it during the request, and what happened to the reply is already told.
      escalations.settle(null, verdict.id, 'expired');
    }
    return refused ? err(refused) : ok();
  }

  async function applyVerdicts(): Promise<void> {
    for (const verdict of escalations.verdicts(null)) {
      if (closed) return;
      const draft = find(verdict.id);
      if (!draft) continue; // a `host` alarm
      try {
        if (verdict.expired) {
          // Only a rollback leaves this to the producer; the sweeper writes its own line.
          const sent = wasSent(draft.bound.eventId);
          digestNotSent(draft, sent ? NOT_SENT.already_sent : ROLLED_BACK);
          escalations.settle(null, verdict.id, 'expired');
        } else if (verdict.choiceId === 'send') await send(verdict);
        else escalations.settle(null, verdict.id, 'applied'); // discard
      } catch (error) {
        // It stays answered: the next change or start tries again.
        process.stderr.write(`draft verdict failed: ${String(error)}\n`);
      }
    }
  }

  let waiting = false;
  function onChange(): void {
    if (waiting || closed) return;
    waiting = true;
    void queue(async () => {
      waiting = false;
      await applyVerdicts();
    });
  }

  const unsubscribe = [
    escalations.onChange(onChange),
    monitor.onDraft?.(({ event, text }) =>
      queue(() => publish(event, text)).catch((error: unknown) => {
        process.stderr.write(`draft not stored: ${String(error)}\n`);
        return false; // it stays readable as a digest line
      })
    ),
  ];
  onChange(); // answers that were waiting when the process stopped

  return {
    send: (verdict) => queue(() => send(verdict)),
    async dispose() {
      closed = true;
      unsubscribe.forEach((stop) => stop?.());
      await last;
    },
  };
}

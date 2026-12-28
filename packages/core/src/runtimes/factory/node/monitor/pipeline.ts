/**
 * What happens to an event (P-04): a rule sends it to the digest or to triage, and a triage verdict
 * becomes a digest line, a suggested reply or a proposal. Nothing here pushes, sends or starts a
 * job, and every target comes from the event, never from the model (SEC-53).
 */
import { createFence } from '@emdash/gates-core/untrusted';
import { err, type Unsubscribe } from '@emdash/shared';
import type { DigestItem, FactoryEvent, Proposal, TriageVerdict } from '../../api/events';
import type { MonitorConfig } from '../../api/monitor';
import type { TriageModel } from '../../api/ports';
import type {
  FleetService,
  HeartbeatService,
  MonitorService,
  ProposalService,
  ServiceDeps,
} from '../../api/services';
import { openFactoryDb } from '../db';
import { dayOf } from '../triage';
import { matchRule, subjectOf, titleOf, type Match } from './rules';

/** Events whose cursor has moved on but whose triage has not finished. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS triage_queue (id TEXT PRIMARY KEY, data TEXT NOT NULL);
`;
const QUOTE = 600;

type TriageError = Extract<Awaited<ReturnType<TriageModel['run']>>, { success: false }>['error'];
const NOT_TRIAGED: Record<TriageError, string> = {
  capped: 'the hourly or daily cap is reached',
  rate_limited: 'the Claude usage limit is reached',
  auth_expired: 'the triage token was rejected',
  invalid_output: 'the answer was not valid',
  failed: 'triage did not run',
};

type DraftHandler = Parameters<NonNullable<MonitorService['onDraft']>>[0];

export interface PipelineDeps extends ServiceDeps {
  heartbeat: HeartbeatService;
  fleet: FleetService;
  proposals: ProposalService;
  triage: TriageModel;
  monitorConfig: () => MonitorConfig;
}

export function createPipeline(deps: PipelineDeps) {
  const { clock, heartbeat, fleet, proposals, triage, monitorConfig } = deps;
  const db = openFactoryDb(deps.config.stateDir, SCHEMA);
  const enqueue = db.prepare('INSERT OR IGNORE INTO triage_queue (id, data) VALUES (?, ?)');
  const next = db.prepare('SELECT id, data FROM triage_queue ORDER BY rowid LIMIT 1');
  const done = db.prepare('DELETE FROM triage_queue WHERE id = ?');
  let onDraft: DraftHandler | null = null;
  let closed = false;
  let draining = false;

  function digest(event: FactoryEvent, line: Partial<DigestItem> = {}): void {
    fleet.addDigest({
      source: event.source,
      kind: 'event',
      subjectKey: subjectOf(event),
      count: 1,
      title: titleOf(event),
      summary: '',
      quote: event.untrustedText.slice(0, QUOTE) || null,
      url: event.url,
      escalationId: null,
      eventId: event.id,
      ...line,
    });
  }

  function propose(proposal: Proposal, event: FactoryEvent): void {
    proposals.add(proposal);
    digest(event, {
      kind: 'proposal',
      summary: 'A job is proposed. Nothing runs until you start it.',
      quote: proposal.title,
    });
  }

  /** A `factory:ready` issue already has its one proposal (R4-9). */
  function alreadyProposed({ source, url }: FactoryEvent): boolean {
    const issue = source === 'linear' && /\/issue\/([A-Z0-9]+-\d+)/i.exec(url ?? '')?.[1];
    return proposals
      .list()
      .some(({ jobSource: s }) => s.kind === 'linear-issue' && s.externalId === issue);
  }

  /** One line a day, also when E-07's projection wrote it first. */
  function noteCap(): void {
    const subjectKey = 'cap:triage';
    const now = clock.now();
    const today = dayOf(now);
    const known = fleet
      .digest(now - 25 * 3_600_000)
      .some((line) => line.subjectKey === subjectKey && dayOf(line.at) === today);
    if (known) return;
    fleet.addDigest({
      source: 'factory',
      kind: 'cap',
      subjectKey,
      count: 1,
      title: 'Triage is capped',
      summary: 'The hourly or daily cap is reached. New events go to the digest without triage.',
      quote: null,
      url: null,
      escalationId: null,
      eventId: null,
    });
  }

  async function apply(event: FactoryEvent, verdict: TriageVerdict): Promise<void> {
    // The model's words are shaped by untrusted text, so they are only ever a quote.
    const quote = `${verdict.reason}\n\n${event.untrustedText}`.trim().slice(0, QUOTE) || null;
    switch (verdict.action) {
      case 'ignore':
        return;
      case 'escalate':
        return digest(event, { quote, summary: 'Triage calls this urgent.', pinned: true });
      case 'propose_job':
        if (!verdict.job || alreadyProposed(event)) break;
        return propose(
          {
            id: `monitor:${event.id}`,
            eventId: event.id,
            url: event.url,
            jobSource: { kind: 'monitor', externalId: event.id },
            title: verdict.job.title,
            body: verdict.job.body,
            state: 'open',
            createdAt: clock.now(),
          },
          event
        );
      case 'draft': {
        const text = verdict.draftText;
        if (!text) break;
        const taken = await onDraft?.({ event, text });
        if (taken || closed) return;
        return digest(event, {
          kind: 'draft',
          quote: text.slice(0, QUOTE),
          summary: 'A reply is suggested. Nothing was sent.',
        });
      }
    }
    digest(event, { quote });
  }

  async function triageOne(event: FactoryEvent, rule: Match['rule']): Promise<void> {
    const fence = createFence();
    const result = await triage
      .run({
        rule,
        container: event.container,
        fencedText: `${fence.preamble}\n\n${fence.wrap('EVENT', event.untrustedText)}`,
      })
      .catch(() => err('failed' as const));
    if (closed) return; // still queued: the next start triages it
    if (result.success) return apply(event, result.data);
    if (result.error === 'capped') noteCap();
    digest(event, { summary: `Not triaged: ${NOT_TRIAGED[result.error]}.` });
  }

  /** One at a time, oldest first. A line is written before its row goes, so a crash loses none. */
  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    try {
      while (!closed && !heartbeat.current().paused) {
        const row = next.get();
        if (!row) return;
        const { event, rule } = JSON.parse(String(row['data'])) as {
          event: FactoryEvent;
          rule: Match['rule'];
        };
        await triageOne(event, rule);
        if (!closed) done.run(String(row['id']));
      }
    } catch (error) {
      // The row stays; the next event, resume or start tries again.
      process.stderr.write(`triage queue stopped: ${String(error)}\n`);
    } finally {
      draining = false;
    }
  }

  const unsubscribe = heartbeat.onChange(() => void drain());
  void drain();

  return {
    propose,
    /** Synchronous up to the stored row: the source's cursor moves on when this returns. */
    onEvent(event: FactoryEvent): void {
      const match = matchRule(event, monitorConfig());
      if (!match) return;
      if (match.action === 'digest') return digest(event, { pinned: match.pinned || undefined });
      enqueue.run(event.id, JSON.stringify({ event, rule: match.rule }));
      void drain();
    },
    onDraft(handler: DraftHandler): Unsubscribe {
      onDraft = handler;
      return () => {
        if (onDraft === handler) onDraft = null;
      };
    },
    dispose() {
      closed = true;
      unsubscribe();
      db.close();
    },
  };
}

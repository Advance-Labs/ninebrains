/** Factory events, triage, proposals and digest (contracts §3.2). There is no draft schema (R3-9). */
import { z } from 'zod';

const sourceSchema = z.enum(['github', 'slack', 'linear']);

export const factoryEventSchema = z.object({
  id: z.string(), // `${source}:${externalId}:${updatedAt}`
  source: sourceSchema,
  kind: z.enum([
    'review_requested',
    'mention',
    'assigned',
    'comment',
    'pr_opened',
    'pr_updated',
    'ci_failed',
    'issue_opened',
    'issue_updated',
    'dm',
    'message',
    'pr_stale', // no activity for 48 h; the source writes it, nobody did it
  ]),
  externalId: z.string(),
  url: z.string().nullable(),
  actor: z.string().nullable(),
  container: z.string(), // 'owner/repo', 'ADV', 'C0123ABC'
  thread: z.string().nullable(), // issue/PR number, Linear issue id, Slack thread_ts
  untrustedText: z.string().max(8000), // never shown to a model unfenced
  occurredAt: z.number().int(),
});
export type FactoryEvent = z.infer<typeof factoryEventSchema>;

/** The model proposes text only. It never names a target. */
export const triageVerdictSchema = z
  .object({
    action: z.enum(['ignore', 'digest', 'draft', 'propose_job', 'escalate']),
    reason: z.string().max(300),
    draftText: z.string().max(4000).nullable(),
    job: z.object({ title: z.string().max(120), body: z.string().max(4000) }).nullable(),
  })
  .strict();
export type TriageVerdict = z.infer<typeof triageVerdictSchema>;

export const proposalSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  url: z.string().nullable(),
  /** J-05 uses this as the job's source, so one Linear issue is one proposed job (R4-9). */
  jobSource: z.object({ kind: z.enum(['linear-issue', 'monitor']), externalId: z.string() }),
  title: z.string().max(120),
  body: z.string().max(4000), // untrusted, fenced by J-04
  state: z.enum(['open', 'consumed', 'dismissed']),
  createdAt: z.number().int(),
});
export type Proposal = z.infer<typeof proposalSchema>;

/** One line per subject. Ready PRs are not digest lines (R5-16). */
export const digestItemSchema = z.object({
  id: z.string(),
  at: z.number().int(),
  source: z.enum(['github', 'slack', 'linear', 'factory']),
  kind: z.enum([
    'event',
    'draft',
    'proposal',
    'blocked',
    'paused',
    'foreign_push',
    'job_done',
    'stall',
    'desktop_offline',
    'budget',
    'cap',
    'host',
    'later',
  ]),
  subjectKey: z.string(), // same convention as dedupeKey's subject
  count: z.number().int().min(1), // events folded into this line
  title: z.string().max(120), // in-app only
  summary: z.string().max(600), // written by the host, never untrusted text
  quote: z.string().max(600).nullable(), // untrusted text, plain text in a distinct container
  url: z.string().nullable(),
  escalationId: z.string().nullable(),
  eventId: z.string().nullable(),
  /** Listed above everything else: a requested review, or what triage calls urgent. */
  pinned: z.boolean().optional(),
});
export type DigestItem = z.infer<typeof digestItemSchema>;

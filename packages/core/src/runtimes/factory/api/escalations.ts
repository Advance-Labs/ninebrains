/** Escalation schemas and the kind table (contracts §3.1). */
import { z } from 'zod';
import { canonicalJson, sha256, sha256Hex } from './canonical';
import { escalationKinds, escalationStates, escalationUrgency, type EscalationKind } from './fleet';

export const producerRoles = ['desktop', 'monitor', 'host'] as const; // set by the runtime
export type ProducerRole = (typeof producerRoles)[number];

export const clientRoleSchema = z.enum(['phone', 'desktop']);
export type ClientRole = z.infer<typeof clientRoleSchema>;

export const escalationChoiceSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(40),
  destructive: z.boolean(),
  /** Who may pick it. Set from the kind table; producers never send choices. */
  roles: z.array(clientRoleSchema).min(1),
});
export type EscalationChoice = z.infer<typeof escalationChoiceSchema>;

/** The exact thing approved. bindingHash = sha256hex(canonicalJson(bound)). */
export const boundPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tool'),
    provider: z.string(),
    toolName: z.string(),
    toolCallId: z.string(),
    inputJson: z.string().max(16_384),
    sessionEpoch: z.string(),
  }),
  z.object({
    type: z.literal('draft'),
    eventId: z.string(),
    target: z.object({
      source: z.enum(['github', 'slack', 'linear']),
      container: z.string(),
      thread: z.string().nullable(),
    }),
    text: z.string().max(4000),
  }),
  z.object({ type: z.literal('subject'), key: z.string() }), // question, host
]);
export type BoundPayload = z.infer<typeof boundPayloadSchema>;

const escalationInputShape = {
  kind: z.enum(escalationKinds),
  title: z.string().max(80), // in-app only, never in a push
  body: z.string().max(4000), // producer-written markdown, no raw HTML, never untrusted text
  /** External text. Rendered as plain text in a distinct container, never inside `body` (R5-20). */
  untrustedText: z.string().max(4000).nullable(),
  subject: z.object({
    projectId: z.string().nullable(),
    taskId: z.string().nullable(),
    jobId: z.string().nullable(),
    conversationId: z.string().nullable(),
    url: z.string().nullable(),
  }),
  bound: boundPayloadSchema,
  recommended: z.string().nullable(), // a choice id from the kind table, else dropped
  dedupeKey: z.string(), // `<kind>:<subject>`
};

/** What a producer sends. Strict: `choices`, `escalate` and every runtime-set field are refused. */
export const escalationInputSchema = z.object(escalationInputShape).strict();
export type EscalationInput = z.infer<typeof escalationInputSchema>;

export const verdictProofSchema = z.object({
  authenticatorData: z.string(),
  clientDataJSON: z.string(),
  signature: z.string(),
});
export type VerdictProof = z.infer<typeof verdictProofSchema>;

export const retractReasons = [
  'answered_elsewhere',
  'producer_gone',
  'superseded',
  'resolved',
] as const;
export type RetractReason = (typeof retractReasons)[number];

export const escalationSchema = z.object({
  ...escalationInputShape,
  id: z.string().min(1), // 128-bit random, base64url
  producer: z.enum(producerRoles),
  producerDeviceId: z.string().nullable(), // the publishing desktop; null for host producers
  urgency: z.enum(escalationUrgency),
  choices: z.array(escalationChoiceSchema), // the kind table's row + 'later'
  bindingHash: z.string().length(64),
  revision: z.number().int().nonnegative(), // +1 whenever `bound` changes
  createdAt: z.number().int(), // host clock
  expiresAt: z.number().int(), // host clock: createdAt + kind TTL
  state: z.enum(escalationStates),
  answer: z
    .object({
      choiceId: z.string(),
      deviceId: z.string(),
      role: clientRoleSchema,
      at: z.number().int(),
      /** Phone answers: the WebAuthn assertion, relayed so the desktop can verify it itself. */
      proof: verdictProofSchema.nullable(),
    })
    .nullable(),
  settledAt: z.number().int().nullable(),
  retractReason: z.enum(retractReasons).nullable(),
});
export type Escalation = z.infer<typeof escalationSchema>;

export const verdictBindingSchema = z.object({
  requestId: z.string(),
  choiceId: z.string(),
  bindingHash: z.string().length(64),
  revision: z.number().int(),
  deviceId: z.string(),
  /** The nonce's expiresAt (min(issued + 5 min, request expiresAt)), not the request's (R5-25). */
  expiresAt: z.number().int(),
  nonce: z.string().min(22), // issued by escalations.open, single use
});
export type VerdictBinding = z.infer<typeof verdictBindingSchema>;

export function verdictChallenge(binding: VerdictBinding): Promise<Uint8Array> {
  return sha256(canonicalJson(binding));
}

export function bindingHash(bound: BoundPayload): Promise<string> {
  return sha256Hex(canonicalJson(bound));
}

const bothRoles: ClientRole[] = ['phone', 'desktop'];
const choice = (id: string, label: string, destructive = false): EscalationChoice => ({
  id,
  label,
  destructive,
  roles: bothRoles,
});
const HOUR = 3_600_000;

export interface EscalationKindRule {
  producer: ProducerRole;
  boundType: BoundPayload['type'];
  urgency: (typeof escalationUrgency)[number];
  /** Whether a phone push may be sent; urgency only decides grouping and quiet hours. */
  pushes: boolean;
  choices: readonly EscalationChoice[];
  ttlMs: number;
  /** withdraw: the phone offer ends; expire: drop with a digest line; defer: keep open, quieter. */
  onExpiry: 'withdraw' | 'expire' | 'defer';
}

/** The kind table (§3.1). The runtime enforces it. */
export const ESCALATION_KINDS: Record<EscalationKind, EscalationKindRule> = {
  permission: {
    producer: 'desktop',
    boundType: 'tool',
    urgency: 'normal',
    pushes: true,
    choices: [choice('allow-once', 'Allow once', true), choice('deny', 'Deny')],
    ttlMs: 10 * 60_000,
    onExpiry: 'withdraw',
  },
  question: {
    producer: 'desktop',
    boundType: 'subject',
    urgency: 'normal',
    pushes: true,
    choices: [], // `later` only: "go to the Mac"
    ttlMs: 4 * HOUR,
    onExpiry: 'withdraw',
  },
  draft: {
    producer: 'monitor',
    boundType: 'draft',
    urgency: 'digest',
    pushes: false,
    choices: [choice('send', 'Send', true), choice('discard', 'Discard')],
    ttlMs: 48 * HOUR,
    onExpiry: 'expire',
  },
  host: {
    producer: 'host',
    boundType: 'subject',
    urgency: 'normal',
    pushes: false,
    choices: [choice('ack', 'Acknowledge')],
    ttlMs: 24 * HOUR,
    onExpiry: 'defer',
  },
};

/** Appended to every row. No table choice id is `later`. */
export const LATER_CHOICE: EscalationChoice = choice('later', 'Later');

/** `later` lowers urgency to `digest`, which is what stops pushes. */
export function mayPush(e: Pick<Escalation, 'kind' | 'state' | 'urgency'>): boolean {
  return ESCALATION_KINDS[e.kind].pushes && e.state === 'open' && e.urgency === 'normal';
}

/** `factoryContract` (contracts §3.6): every procedure and live model, with its role column. */
import { defineContract, fallible, liveModel, liveState } from '@emdash/wire/rpc';
import { z } from 'zod';
import {
  authHelloSchema,
  deviceSchema,
  pendingRegistrationSchema,
  phoneRegistrationSchema,
  pushSubscriptionSchema,
  uvInputSchema,
} from './devices';
import {
  clientRoleSchema,
  escalationInputSchema,
  escalationSchema,
  verdictBindingSchema,
  verdictProofSchema,
} from './escalations';
import { digestItemSchema, proposalSchema } from './events';
import { fleetGroups, fleetRowSchema } from './fleet';
import {
  heartbeatSchema,
  hostCapsSchema,
  monitorConfigSchema,
  monitorSettingsSchema,
  monitorStatusSchema,
} from './monitor';

export const FACTORY_API_VERSION = '1.0';
export const AUTH_HELLO_TIMEOUT_MS = 5_000;

/** The server speaks first. */
export const challengeFrameSchema = z.object({
  type: z.literal('challenge'),
  connNonce: z.string(),
  serverTime: z.number().int(),
  apiVersion: z.string(),
});
export type ChallengeFrame = z.infer<typeof challengeFrameSchema>;

export const factoryErrorSchema = z.object({
  type: z.enum([
    'forbidden_kind',
    'invalid_input',
    'not_found',
    'not_producer',
    'not_settleable',
    'already_answered',
    'expired',
    'stale_binding',
    'unknown_choice',
    'choice_forbidden_for_role',
    'bad_signature',
    'nonce_used',
    'rate_limited',
    'unauthorized',
    'bad_code',
    'pairing_voided',
    'endpoint_forbidden',
    'unavailable',
  ]),
});
export type FactoryError = z.infer<typeof factoryErrorSchema>['type'];

/** The desktop's persisted Pause record, as `fleet.publish` carries it (same shape as §4). */
export const fleetPauseSchema = z.object({
  paused: z.boolean(),
  reason: z.string().nullable(),
  at: z.number().int().nullable(),
  source: z.enum(['user', 'budget', 'host']).nullable(),
});
export type FleetPause = z.infer<typeof fleetPauseSchema>;

export const fleetPublishSchema = z.object({
  rows: z.array(fleetRowSchema),
  idleMs: z.number().int().nonnegative(),
  pause: fleetPauseSchema,
});
export type FleetPublish = z.infer<typeof fleetPublishSchema>;

export const fleetCountsSchema = z.object(
  Object.fromEntries(fleetGroups.map((group) => [group, z.number().int().nonnegative()])) as Record<
    (typeof fleetGroups)[number],
    z.ZodNumber
  >
);
export type FleetCounts = z.infer<typeof fleetCountsSchema>;

export const verdictSchema = z.object({
  id: z.string(),
  choiceId: z.string().nullable(),
  expired: z.boolean(),
  proof: verdictProofSchema.nullable(),
  binding: verdictBindingSchema.nullable(),
});

export const settleOutcomeSchema = z.enum(['applied', 'stale', 'expired']);

const id = z.object({ id: z.string() });
const none = z.void().optional();
const call = <I extends z.ZodTypeAny, D extends z.ZodTypeAny>(input: I, data: D) =>
  fallible({ input, data, error: factoryErrorSchema });
const act = <I extends z.ZodTypeAny>(input: I) => fallible({ input, error: factoryErrorSchema });
const live = <D extends z.ZodTypeAny>(data: D) =>
  liveModel({ key: z.void().optional(), states: { value: liveState({ data }) } });

export const factoryContract = defineContract({
  auth: defineContract({
    hello: call(
      authHelloSchema,
      z.object({
        role: z.enum([...clientRoleSchema.options, 'none']),
        deviceId: z.string().nullable(),
      })
    ),
    uv: call(uvInputSchema, z.object({ expiresAt: z.number().int() })),
  }),
  escalations: defineContract({
    publish: call(
      escalationInputSchema,
      z.object({ id: z.string(), deduped: z.boolean(), revision: z.number().int() })
    ),
    /** Every answered and expired-unsettled request of the subscriber: a subscribe replays. */
    verdicts: live(z.array(verdictSchema)),
    settle: act(z.object({ id: z.string(), outcome: settleOutcomeSchema })),
    retract: act(z.object({ id: z.string(), reason: z.enum(['resolved', 'superseded']) })),
    /** Open, answered and the last 50 closed. */
    list: live(z.array(escalationSchema)),
    open: call(
      id,
      z.object({
        escalation: escalationSchema,
        nonce: z.object({ nonce: z.string(), expiresAt: z.number().int() }),
      })
    ),
    answer: call(
      z.object({ binding: verdictBindingSchema, proof: verdictProofSchema.nullable() }),
      escalationSchema
    ),
  }),
  fleet: defineContract({
    publish: act(fleetPublishSchema),
    rows: live(z.array(fleetRowSchema)),
    counts: live(fleetCountsSchema),
  }),
  digest: defineContract({
    list: call(z.object({ since: z.number().int() }), z.array(digestItemSchema)),
  }),
  proposals: defineContract({
    list: call(none, z.array(proposalSchema)),
    consume: call(id, proposalSchema),
    dismiss: call(id, proposalSchema),
  }),
  monitor: defineContract({
    status: call(none, monitorStatusSchema),
    /** So a settings form changes one field without dropping the others. */
    config: call(none, monitorSettingsSchema),
    configure: act(monitorConfigSchema),
  }),
  hostCaps: defineContract({ get: call(none, hostCapsSchema), set: act(hostCapsSchema) }),
  factory: defineContract({
    pause: act(z.object({ reason: z.string(), assertion: verdictProofSchema.optional() })),
    resume: act(none),
  }),
  devices: defineContract({
    createPhonePairing: call(
      z.object({ codeHash: z.string().regex(/^[0-9a-f]{64}$/) }),
      z.object({ expiresAt: z.number().int() })
    ),
    pending: live(z.array(pendingRegistrationSchema)),
    activate: act(id),
    register: call(phoneRegistrationSchema, z.object({ deviceId: z.string(), token: z.string() })),
    list: call(none, z.array(deviceSchema)),
    revoke: act(id),
    /** What the phone subscribes with; `null` until the host has a VAPID key. */
    pushKey: call(none, z.object({ applicationServerKey: z.string().nullable() })),
    setPushSubscription: act(pushSubscriptionSchema),
  }),
  heartbeat: live(heartbeatSchema),
});
export type FactoryContract = typeof factoryContract;

export interface FactoryAccess {
  /** `uv`: the phone also needs a UV session on this connection (R3-8). */
  phone?: 'session' | 'uv';
  desktop?: true;
  /** Callable before pairing. */
  none?: true;
  /** Desktop main asks for local presence first. Desktop-side only; the host cannot see it. */
  presence?: true;
}

const both: FactoryAccess = { phone: 'session', desktop: true };
const read: FactoryAccess = { phone: 'uv', desktop: true };
const desktop: FactoryAccess = { desktop: true };
const gated: FactoryAccess = { desktop: true, presence: true };

/** The role column. Each role's allowlist is exactly the rows naming it. */
export const FACTORY_ACCESS: Record<string, FactoryAccess> = {
  'auth.hello': { ...both, none: true },
  'auth.uv': { phone: 'session' },
  'escalations.publish': desktop,
  'escalations.verdicts': desktop,
  'escalations.settle': desktop,
  'escalations.retract': desktop,
  'escalations.list': read,
  'escalations.open': { phone: 'uv' },
  'escalations.answer': read, // presence on the desktop for a draft `send`
  'fleet.publish': desktop,
  'fleet.rows': read,
  'fleet.counts': both,
  'digest.list': read,
  'proposals.list': desktop,
  'proposals.consume': gated,
  'proposals.dismiss': desktop,
  'monitor.status': read,
  'monitor.config': desktop,
  'monitor.configure': gated,
  'hostCaps.get': desktop,
  'hostCaps.set': gated,
  'factory.pause': both, // the phone also sends an assertion
  'factory.resume': gated,
  'devices.createPhonePairing': gated,
  'devices.pending': desktop,
  'devices.activate': gated,
  'devices.register': { none: true },
  'devices.list': desktop,
  'devices.revoke': gated,
  'devices.pushKey': { phone: 'session' },
  'devices.setPushSubscription': { phone: 'session' },
  heartbeat: both,
};

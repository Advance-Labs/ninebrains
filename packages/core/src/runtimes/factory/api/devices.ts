/** Devices, pairing, push and the connection hello (contracts §3.4, §3.6). */
import { z } from 'zod';
import { clientRoleSchema, verdictProofSchema } from './escalations';

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export const pushSubscriptionSchema = z.object({
  endpoint: z.string().url(),
  p256dh: z.string(),
  auth: z.string(),
});
export type PushSubscription = z.infer<typeof pushSubscriptionSchema>;

export const deviceSchema = z.object({
  id: z.string(),
  role: clientRoleSchema,
  label: z.string().max(40),
  tokenHash: z.string().length(64).nullable(), // phone: sha256 of the bearer token
  credential: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('webauthn'),
      credentialId: z.string(),
      publicKeyCose: z.string(),
      signCount: z.number().int().nonnegative(),
      backupEligible: z.boolean(),
      backupState: z.boolean(),
      rpId: z.string(),
    }),
    z.object({ type: z.literal('ed25519'), publicKey: z.string() }), // raw key, base64url
  ]),
  pushSubscription: pushSubscriptionSchema.nullable(),
  lastTestPushAckAt: z.number().int().nullable(),
  /** Phone devices are inert (token refused) until the desktop calls devices.activate (R4-1). */
  activatedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
});
export type Device = z.infer<typeof deviceSchema>;

export const PHONE_PAIRING_TTL_MS = 10 * 60_000;
export const phonePairingSchema = z.object({
  codeHash: hex64, // sha256(code); the code itself never reaches the host
  expiresAt: z.number().int(),
  usedAt: z.number().int().nullable(),
  registrations: z.number().int(), // a second registration voids the pairing
});
export type PhonePairing = z.infer<typeof phonePairingSchema>;

/** What the phone sends to devices.register. Never the code (R4-1). */
export const phoneRegistrationSchema = z
  .object({
    codeHash: hex64, // lookup id only
    attestation: z.object({ attestationObject: z.string(), clientDataJSON: z.string() }),
    /** HMAC-SHA256(key = code, credentialId || publicKeyCose), base64url. Desktop-checked only. */
    mac: z.string(),
    label: z.string().max(40),
  })
  .strict();
export type PhoneRegistration = z.infer<typeof phoneRegistrationSchema>;

/** A registration the desktop still has to check and pin. */
export const pendingRegistrationSchema = z.object({
  deviceId: z.string(),
  registration: phoneRegistrationSchema,
});
export type PendingRegistration = z.infer<typeof pendingRegistrationSchema>;

export const NONCE_TTL_MS = 5 * 60_000;
export const nonceSchema = z.object({
  nonce: z.string(),
  deviceId: z.string(),
  requestId: z.string(),
  expiresAt: z.number().int(), // min(issued + 5 min, request expiresAt)
  usedAt: z.number().int().nullable(),
});
export type Nonce = z.infer<typeof nonceSchema>;

/** Endpoint hosts a push subscription may use. Anything else is refused at setPushSubscription. */
export const PUSH_ENDPOINT_HOSTS = [
  '*.push.apple.com',
  'fcm.googleapis.com',
  '*.push.services.mozilla.com',
  '*.notify.windows.com',
] as const;

export function isAllowedPushEndpoint(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.port !== '') return false;
  return PUSH_ENDPOINT_HOSTS.some((host) =>
    host.startsWith('*.') ? url.hostname.endsWith(host.slice(1)) : url.hostname === host
  );
}

/** The only push payload. Encrypted (RFC 8291) before it leaves the host. */
export const pushPayloadSchema = z
  .object({
    v: z.literal(1),
    kind: z.enum(['needs_you', 'digest', 'test']),
    count: z.number().int().nonnegative(),
    ref: z.string().nullable(), // requestId or null; no names, repos or text
  })
  .strict();
export type PushPayload = z.infer<typeof pushPayloadSchema>;

export const UV_SESSION_MS = 15 * 60_000;

export const authHelloSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('phone'), deviceToken: z.string() }),
  z.object({
    role: z.literal('desktop'),
    deviceId: z.string(),
    epoch: z.string(),
    signature: z.string(), // Ed25519 over canonicalJson({op:'hello', connNonce, epoch}), base64url
  }),
  z.object({ role: z.literal('none') }), // only devices.register may follow
]);
export type AuthHello = z.infer<typeof authHelloSchema>;

export const uvInputSchema = z.object({ assertion: verdictProofSchema });

/**
 * Machines → a host → Devices (software factory V-02). What the renderer sees of the factory host:
 * no token hash, credential or push endpoint ever crosses this contract.
 */
import { defineContract, fallible, liveJob } from '@emdash/wire/rpc';
import { z } from 'zod';
import { factoryHostSettingsSchema } from '@core/features/brain/api/factory-budgets';

/** The machine this desktop's one factory client belongs to. */
export const factoryAttachmentSchema = z.object({
  machineId: z.string().min(1),
  gatewayUrl: factoryHostSettingsSchema.shape.gatewayUrl.unwrap(),
});
export type FactoryAttachment = z.infer<typeof factoryAttachmentSchema>;

export const factoryHostErrorSchema = z.object({
  type: z.enum([
    'unavailable',
    'invalid',
    'presence',
    /** Another machine holds the one connection; detach it first. */
    'attached_elsewhere',
    /** The phone is no longer trusted here, but the host was not told. */
    'host_not_told',
  ]),
  message: z.string(),
});
export type FactoryHostError = z.infer<typeof factoryHostErrorSchema>;

export const factoryDeviceViewSchema = z.object({
  id: z.string(),
  role: z.enum(['phone', 'desktop']),
  label: z.string(),
  /** `null` when only this desktop knows the device, not the host. */
  lastSeenAt: z.number().int().nullable(),
  thisDesktop: z.boolean(),
  /** Phones only. */
  push: z.object({ subscribed: z.boolean(), lastAckAt: z.number().int().nullable() }).nullable(),
  /** This desktop does not accept its answers: never confirmed here, or made for another host name. */
  repair: z.boolean(),
});
export type FactoryDeviceView = z.infer<typeof factoryDeviceViewSchema>;

export const factoryHostOverviewSchema = z.object({
  attachment: factoryAttachmentSchema.nullable(),
  connection: z.enum(['connecting', 'connected', 'unreachable', 'refused', 'version_mismatch']),
  /** This desktop's public key, for `authorize-desktop`. `null` until a gateway is set. */
  desktopKey: z.string().nullable(),
  host: z.object({ version: z.string().nullable(), apiVersion: z.string() }).nullable(),
  push: z.object({ consecutiveFailures: z.number().int() }).nullable(),
  devices: z.array(factoryDeviceViewSchema),
});
export type FactoryHostOverview = z.infer<typeof factoryHostOverviewSchema>;

export const pairPhoneProgressSchema = z.discriminatedUnion('step', [
  /** `url` holds the pairing code. It is drawn as a QR code and shown nowhere else. */
  z.object({ step: z.literal('code'), url: z.string(), expiresAt: z.number().int() }),
  /** A registration arrived: the code is gone. */
  z.object({ step: z.literal('checking') }),
  z.object({ step: z.literal('confirm'), fingerprint: z.string() }),
]);
export type PairPhoneProgress = z.infer<typeof pairPhoneProgressSchema>;

export const pairPhoneErrorSchema = z.object({
  type: z.enum([
    'unavailable',
    'presence_refused',
    'expired',
    'voided',
    'untrusted_registration',
    'cancelled',
    'host_refused',
  ]),
});
export type PairPhoneError = z.infer<typeof pairPhoneErrorSchema>;

export const factoryHostDomain = 'factoryHost' as const;

export const factoryHostContract = defineContract({
  overview: fallible({
    input: z.object({}),
    data: factoryHostOverviewSchema,
    error: factoryHostErrorSchema,
  }),
  /** A new address asks for presence; the same one again only reconnects. */
  setGateway: fallible({
    input: z.object({ machineId: z.string(), gatewayUrl: z.string() }),
    data: z.void(),
    error: factoryHostErrorSchema,
  }),
  detach: fallible({ input: z.object({}), data: z.void(), error: factoryHostErrorSchema }),
  pairPhone: liveJob({
    input: z.object({}),
    progress: pairPhoneProgressSchema,
    result: z.object({ label: z.string() }),
    error: pairPhoneErrorSchema,
  }),
  revokeDevice: fallible({
    input: z.object({ id: z.string().min(1) }),
    data: z.void(),
    error: factoryHostErrorSchema,
  }),
});

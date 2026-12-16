import { z } from 'zod';

/** What we show and compare. The key itself never leaves the verifier. */
export const sshHostKeySchema = z.object({
  algorithm: z.string(),
  /** OpenSSH form: `SHA256:` plus unpadded base64. */
  fingerprint: z.string(),
});

/** `destination` is the machine itself; `jump` is a ProxyJump hop in front of it. */
export const sshHostKeyRoleSchema = z.enum(['destination', 'jump']);

export const sshHostKeyTargetSchema = z.object({
  role: sshHostKeyRoleSchema,
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535),
});

export const sshHostKeyEntrySchema = sshHostKeyTargetSchema.extend({
  /** Null until the first successful connection, or after the user removes it. */
  trusted: sshHostKeySchema.nullable(),
  /** The jump host is already trusted by the user's own OpenSSH known_hosts. */
  trustedByOpenSsh: z.boolean().optional(),
});

export const sshHostKeyChangeSchema = sshHostKeyTargetSchema.extend({
  trusted: sshHostKeySchema.nullable(),
  presented: sshHostKeySchema.nullable(),
  /** False when the old key lives in a file Ninebrains does not own. */
  removable: z.boolean(),
});

export type SshHostKey = z.infer<typeof sshHostKeySchema>;
export type SshHostKeyTarget = z.infer<typeof sshHostKeyTargetSchema>;
export type SshHostKeyEntry = z.infer<typeof sshHostKeyEntrySchema>;
export type SshHostKeyChange = z.infer<typeof sshHostKeyChangeSchema>;

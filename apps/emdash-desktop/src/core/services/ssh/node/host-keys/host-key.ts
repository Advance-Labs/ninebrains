import { createHash } from 'node:crypto';
import { BRAND_NAME } from '@core/primitives/app-identity/api/app-identity';
import type { SshHostKey, SshHostKeyChange } from '@core/primitives/ssh/api';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';

export type HostKeyAddress = { host: string; port: number };

/** Reads the algorithm and fingerprint from an SSH wire-format public key. */
export function describeHostKey(key: Buffer): SshHostKey {
  const length = key.length >= 4 ? key.readUInt32BE(0) : 0;
  if (length === 0 || length > key.length - 4) throw new Error('Malformed SSH host key');
  return {
    algorithm: key.toString('latin1', 4, 4 + length),
    fingerprint: `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`,
  };
}

export function normalizeHost(host: string): string {
  return host
    .trim()
    .replace(/^\[(.*)\]$/, '$1')
    .toLowerCase();
}

/** Raised before authentication, so no credential has been offered to the host. */
export class SshHostKeyChangedError extends SshConnectionFailure {
  readonly name = 'SshHostKeyChangedError';

  constructor(
    readonly change: SshHostKeyChange,
    message = changedMessage(change)
  ) {
    super('host-key', message);
  }
}

function changedMessage({ role, host, port, trusted, presented }: SshHostKeyChange): string {
  const subject = role === 'jump' ? 'jump host' : 'host';
  return [
    `The SSH key of ${subject} ${host}:${port} has changed. ${BRAND_NAME} stopped before signing in to it.`,
    trusted ? `Trusted: ${trusted.fingerprint}.` : '',
    presented ? `Presented: ${presented.fingerprint}.` : '',
    'If you did not expect this, someone may be intercepting the connection. If the host was reinstalled, remove the old key and connect again.',
  ]
    .filter(Boolean)
    .join(' ');
}

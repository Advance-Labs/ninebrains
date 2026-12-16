import { BRAND_NAME } from '@core/primitives/app-identity/api/app-identity';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import { SshHostKeyChangedError } from '../host-keys/host-key';

const CHANGED = /Host key for (\S+) has changed and you have requested strict checking/;
const UNKNOWN = /No \S+ host key is known for (\S+) and you have requested strict checking/;
const REFUSED = /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/;
const OFFENDING = /Offending (\S+) key in (.+):\d+/;
const FINGERPRINT = /SHA256:[A-Za-z0-9+/]{43}/;

/**
 * Recognizes OpenSSH refusing a jump or proxy host's key. Without this the exit looks like a lost
 * network, and the app would retry forever.
 */
export function hostKeyRejectionFromStderr(
  lines: readonly string[],
  managedKnownHosts?: string,
  /** What `JumpHostTrust` could not check. */
  unchecked: readonly string[] = []
): SshConnectionFailure | undefined {
  const text = lines.join('\n');
  if (!REFUSED.test(text)) return undefined;
  const name = CHANGED.exec(text)?.[1];
  if (!name) {
    const unknown = UNKNOWN.exec(text)?.[1];
    const why =
      unchecked.length > 0 ? ` New keys are not accepted because ${unchecked.join(', and ')}.` : '';
    return new SshConnectionFailure(
      'host-key',
      `OpenSSH could not verify the host key of ${unknown ? `jump host ${unknown}` : 'a jump or proxy host'}, so ${BRAND_NAME} did not connect.${why} In a terminal, connect to that host once with "ssh -o StrictHostKeyChecking=ask", check its fingerprint and accept it. Then try again.`
    );
  }
  const bracketed = /^\[(.+)\]:(\d+)$/.exec(name);
  const host = bracketed?.[1] ?? name;
  const port = bracketed ? Number(bracketed[2]) : 22;
  const [, algorithm, file] = OFFENDING.exec(text) ?? [];
  const fingerprint = FINGERPRINT.exec(text)?.[0];
  const removable = managedKnownHosts !== undefined && file === managedKnownHosts;
  const change = {
    role: 'jump' as const,
    host,
    port,
    trusted: null,
    presented: fingerprint ? { algorithm: algorithm ?? 'unknown', fingerprint } : null,
    removable,
  };
  if (removable || !file) return new SshHostKeyChangedError(change);
  return new SshHostKeyChangedError(
    change,
    `The SSH key of jump host ${host}:${port} has changed. ${BRAND_NAME} stopped before signing in to it.${
      fingerprint ? ` Presented: ${fingerprint}.` : ''
    } The old key is in ${file}. If the host was reinstalled, remove it there with: ssh-keygen -R "${name}"`
  );
}

import type { ConnectConfig, ServerHostKeyAlgorithm } from 'ssh2';
import type { SshHostKey } from '@core/primitives/ssh/api';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import {
  describeHostKey,
  normalizeHost,
  SshHostKeyChangedError,
  type HostKeyAddress,
} from './host-key';
import type { HostKeyStore } from './host-key-store';

/** One connection attempt's view of host-key trust. */
export interface HostKeyCheck {
  /** The caller's config with verification installed. */
  readonly config: ConnectConfig;
  /** Why verification refused the host; ssh2 itself only reports "Host denied". */
  readonly failure?: Error;
  /**
   * Call once the host accepted our sign-in. Persists a key seen for the first time and rejects if
   * it cannot. Undefined when nothing needs saving.
   */
  confirm(): Promise<void> | undefined;
}

export interface HostKeyVerifier {
  open(config: ConnectConfig): Promise<HostKeyCheck>;
}

/**
 * Trust on first use. Verification runs inside ssh2's `hostVerifier`, which is before user
 * authentication starts, so a changed host never receives a password or signature.
 */
export class HostKeyTrust implements HostKeyVerifier {
  constructor(private readonly store: HostKeyStore) {}

  async open(config: ConnectConfig): Promise<HostKeyCheck> {
    if (!config.host) throw new SshConnectionFailure('configuration', 'SSH host is missing');
    const address = { host: normalizeHost(config.host), port: config.port ?? 22 };
    const known = await this.readTrusted(address);
    let accepted: SshHostKey | undefined;
    let firstUse = false;
    let failure: Error | undefined;

    const verify = async (key: Buffer): Promise<boolean> => {
      const presented = describeHostKey(key);
      // A rekey must keep the identity this connection started with.
      const trusted = accepted ?? (await this.readTrusted(address));
      if (trusted && trusted.fingerprint !== presented.fingerprint) {
        failure = changed(address, trusted, presented);
        return false;
      }
      firstUse ||= !trusted;
      accepted = presented;
      return true;
    };

    return {
      config: {
        ...config,
        ...(known ? { algorithms: preferAlgorithm(config.algorithms, known.algorithm) } : {}),
        hostHash: undefined,
        hostVerifier: (key: Buffer, respond: (valid: boolean) => void) => {
          verify(key).then(respond, (error: unknown) => {
            failure = error instanceof Error ? error : new Error(String(error));
            respond(false);
          });
        },
      },
      get failure() {
        return failure;
      },
      confirm: () => {
        if (!accepted) {
          return Promise.reject(
            new SshConnectionFailure('host-key', 'The SSH host key was not verified')
          );
        }
        if (!firstUse) return undefined;
        const presented = accepted;
        return this.store.remember(address, presented).then(
          (trusted) => {
            if (trusted.fingerprint !== presented.fingerprint)
              throw changed(address, trusted, presented);
          },
          (cause: unknown) => {
            throw new SshConnectionFailure('configuration', 'Could not save the SSH host key', {
              cause,
            });
          }
        );
      },
    };
  }

  private async readTrusted(address: HostKeyAddress): Promise<SshHostKey | null> {
    try {
      return await this.store.get(address);
    } catch (cause) {
      throw new SshConnectionFailure('configuration', 'Could not read the trusted SSH host key', {
        cause,
      });
    }
  }
}

function changed(
  address: HostKeyAddress,
  trusted: SshHostKey,
  presented: SshHostKey
): SshHostKeyChangedError {
  return new SshHostKeyChangedError({
    role: 'destination',
    ...address,
    trusted,
    presented,
    removable: true,
  });
}

/**
 * Ask for the trusted key type first, as OpenSSH does. Otherwise a host that gains a second key
 * type would look like a changed host.
 */
function preferAlgorithm(
  algorithms: ConnectConfig['algorithms'],
  algorithm: string
): ConnectConfig['algorithms'] {
  const preferred = (
    algorithm === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [algorithm]
  ) as ServerHostKeyAlgorithm[];
  return { ...algorithms, serverHostKey: { remove: preferred, prepend: preferred, append: [] } };
}

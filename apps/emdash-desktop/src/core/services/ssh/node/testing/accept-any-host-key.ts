import type { HostKeyVerifier } from '../host-keys/host-key-trust';

/** For tests whose fake ssh2 client performs no key exchange. Never use in production code. */
export const acceptAnyHostKey: HostKeyVerifier = {
  open: async (config) => ({ config, confirm: () => undefined }),
};

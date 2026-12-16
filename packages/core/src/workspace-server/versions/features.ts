/** Protocol minor that introduced the host catalog and shared session control. */
export const SHARED_HOST_MIN_MINOR = 1;

/** Pass the minor agreed in the handshake, not either side's own version. */
export function supportsSharedHost(agreedMinor: number): boolean {
  return agreedMinor >= SHARED_HOST_MIN_MINOR;
}

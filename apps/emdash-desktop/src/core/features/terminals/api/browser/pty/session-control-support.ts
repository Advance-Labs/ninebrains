import { isLocalHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import { getHostsClient } from '@core/services/hosts/api/client';

/** Whether a host's server has session control. Undefined while it is not connected. */
export async function hostSupportsSessionControl(host: HostRef): Promise<boolean | undefined> {
  if (isLocalHostRef(host)) return undefined; // `SessionControl` is off without asking
  const support = await (await getHostsClient()).getSessionControlSupport({ host });
  return support === 'unknown' ? undefined : support === 'supported';
}

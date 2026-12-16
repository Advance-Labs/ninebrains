import { useQuery } from '@tanstack/react-query';
import { getHostsClient } from '@core/services/hosts/api/client';
import type { OtherClients } from './server-action-warning';

const REFRESH_INTERVAL_MS = 10_000;

/** Undefined until the first answer. */
export function useOtherClients(
  machineId: string | undefined,
  enabled: boolean
): OtherClients | undefined {
  const { data } = useQuery({
    queryKey: ['machine-other-clients', machineId],
    queryFn: () => fetchOtherClients(machineId!),
    enabled: enabled && machineId !== undefined,
    refetchInterval: REFRESH_INTERVAL_MS,
  });
  return enabled ? data : undefined;
}

/** Asks the server now; used right before an action that disconnects everyone. */
export async function fetchOtherClients(machineId: string): Promise<OtherClients> {
  try {
    const client = await getHostsClient();
    return (await client.getConnectedClients({ connectionId: machineId })).others;
  } catch {
    return null;
  }
}

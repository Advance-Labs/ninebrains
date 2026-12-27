/** Ninebrains: loads and saves the factory host's settings (V-05). */
import { toast } from '@emdash/ui/react/primitives';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getMissionControlClient } from '@core/features/mission-control/api/browser/client';
import type { HostError, HostSettings } from '@core/features/mission-control/api/contract';
import { HostSettingsForm } from './host-settings-form';

const queryKey = ['factory-host-settings'];
/** The host checks an identity right after a save; this shows its result without a reload. */
const REFRESH_MS = 10_000;

async function load(): Promise<HostSettings | HostError> {
  const result = await (await getMissionControlClient()).settings({});
  return result.success ? result.data : result.error;
}

export function HostSettingsSection() {
  const queryClient = useQueryClient();
  const { data, error } = useQuery({ queryKey, queryFn: load, refetchInterval: REFRESH_MS });

  const saved = async (
    result: { success: true } | { success: false; error: HostError }
  ): Promise<boolean> => {
    if (!result.success) toast.error(result.error.message);
    else await queryClient.invalidateQueries({ queryKey });
    return result.success;
  };

  if (error) return <p className="text-sm text-foreground-error">{error.message}</p>;
  if (!data) return null;
  if ('type' in data) return <p className="text-sm text-foreground-muted">{data.message}</p>;
  return (
    <HostSettingsForm
      settings={data}
      onSaveCaps={async (caps) => saved(await (await getMissionControlClient()).saveCaps(caps))}
      onSaveMonitor={async (config) =>
        saved(await (await getMissionControlClient()).saveMonitor(config))
      }
    />
  );
}

/** Ninebrains: loads and saves the factory host's settings (V-05). */
import { toast } from '@emdash/ui/react/primitives';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getMissionControlClient } from '@core/features/mission-control/api/browser/client';
import type { HostError, HostSettings } from '@core/features/mission-control/api/contract';
import { HostSettingsForm } from './host-settings-form';

const queryKey = ['factory-host-settings'];
/** The host checks an identity right after a save; this shows its result without a reload. */
const REFRESH_MS = 10_000;

/** Throws, so that the query keeps the last settings (and the form its edits) on a failed poll. */
async function load(): Promise<HostSettings> {
  const result = await (await getMissionControlClient()).settings({});
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

export function HostSettingsSection() {
  const queryClient = useQueryClient();
  const { data, error } = useQuery({
    queryKey,
    queryFn: load,
    refetchInterval: REFRESH_MS,
    retry: false, // the next refresh is the retry
  });

  const saved = async (
    result: { success: true } | { success: false; error: HostError }
  ): Promise<boolean> => {
    if (!result.success) toast.error(result.error.message);
    else await queryClient.invalidateQueries({ queryKey });
    return result.success;
  };

  return (
    <>
      {error && <p className="text-sm text-foreground-muted">{error.message}</p>}
      {data && (
        <HostSettingsForm
          settings={data}
          onSaveCaps={async (caps) => saved(await (await getMissionControlClient()).saveCaps(caps))}
          onSaveMonitor={async (config) =>
            saved(await (await getMissionControlClient()).saveMonitor(config))
          }
        />
      )}
    </>
  );
}

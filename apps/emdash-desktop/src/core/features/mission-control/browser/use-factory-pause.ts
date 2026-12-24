/** Ninebrains: the factory's Pause as main publishes it, and the Resume call (J-02). */
import { toast } from '@emdash/ui/react/primitives';
import { remote, type RemoteModel } from '@emdash/wire/state';
import { brainContract } from '@core/features/brain/api';
import { getBrainClient } from '@core/features/brain/api/browser/client';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';

let overviewRemote: Promise<RemoteModel<typeof brainContract.overview>> | undefined;

const getOverviewRemote = () =>
  (overviewRemote ??= getBrainClient().then((client) =>
    remote(brainContract.overview, client.overview, { lingerMs: 15_000 })
  ));

/** Main asks for presence before it resumes; a refusal comes back as a message. */
async function resume(): Promise<void> {
  const result = await (await getBrainClient()).resumeFactory();
  if (!result.success) toast.error(result.error.message);
}

export function useFactoryPause(): { reasons: string[] | null; resume: () => void } {
  const dispatcher = useRemoteModelState(
    brainContract.overview,
    getOverviewRemote,
    undefined,
    'dispatcher'
  );
  return {
    reasons: dispatcher.value?.factoryPause?.reasons ?? null,
    resume: () => void resume(),
  };
}

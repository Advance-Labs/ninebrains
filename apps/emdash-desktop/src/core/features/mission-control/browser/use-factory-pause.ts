/** Ninebrains: the factory's Pause as main publishes it (J-02), and Pause and Resume for this Mac and the host (V-05). */
import { toast } from '@emdash/ui/react/primitives';
import { remote, type RemoteModel } from '@emdash/wire/state';
import { brainContract } from '@core/features/brain/api';
import { getBrainClient } from '@core/features/brain/api/browser/client';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { getMissionControlClient } from '../api/browser/client';

let overviewRemote: Promise<RemoteModel<typeof brainContract.overview>> | undefined;

const getOverviewRemote = () =>
  (overviewRemote ??= getBrainClient().then((client) =>
    remote(brainContract.overview, client.overview, { lingerMs: 15_000 })
  ));

/** Main asks for presence before it resumes; a refusal comes back as a message. */
async function resume(): Promise<void> {
  const result = await (await getMissionControlClient()).resume({});
  if (!result.success) toast.error(result.error.message);
}

async function pause(): Promise<void> {
  const client = await getMissionControlClient();
  const result = await client.pause({ reason: 'Paused from Mission Control' });
  if (!result.success) toast.error(result.error.message);
}

export function useFactoryPause(): {
  /** Undefined until main has published the state. */
  paused: boolean | undefined;
  reasons: string[] | null;
  pause: () => void;
  resume: () => void;
} {
  const dispatcher = useRemoteModelState(
    brainContract.overview,
    getOverviewRemote,
    undefined,
    'dispatcher'
  );
  return {
    paused: dispatcher.value && dispatcher.value.factoryPause != null,
    reasons: dispatcher.value?.factoryPause?.reasons ?? null,
    pause: () => void pause(),
    resume: () => void resume(),
  };
}

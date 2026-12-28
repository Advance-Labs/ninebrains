import { createScope } from '@emdash/shared/concurrency';
import type { LiveModelClientHandle, LiveModelDef, LiveStateData } from '@emdash/wire/rpc';
import { observe, remote, type Snapshot } from '@emdash/wire/state';
import { useEffect, useState } from 'react';

type Value<Def extends LiveModelDef> = LiveStateData<Def['states']['value']>;

/** Follows one of the factory's live models for as long as the component is on the screen. */
export function useLive<Def extends LiveModelDef>(handle: LiveModelClientHandle<Def>) {
  const [snapshot, setSnapshot] = useState<Snapshot<Value<Def> | undefined>>();
  useEffect(() => {
    const scope = createScope({ label: 'mobile:live' });
    const model = remote(handle.def as LiveModelDef, handle as unknown as LiveModelClientHandle, {
      scope,
    });
    observe(model(undefined).states.value!, (next) => setSnapshot(next as typeof snapshot), {
      scope,
    });
    return () => void scope.dispose();
  }, [handle]);
  return snapshot;
}

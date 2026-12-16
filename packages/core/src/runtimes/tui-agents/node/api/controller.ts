import { err } from '@emdash/shared';
import { createController } from '@emdash/wire/rpc';
import { tuiAgentsContract } from '#runtimes/tui-agents/api';
import type { TuiAgentsRuntime } from '#runtimes/tui-agents/node/runtime/runtime';
import { createTuiAgentsProcedures } from './procedures';

export function createTuiAgentsController(runtime: TuiAgentsRuntime) {
  const procedures = createTuiAgentsProcedures(runtime);
  return createController(tuiAgentsContract, {
    ...procedures,
    // Ninebrains: stubs until the host side of session control lands (shared-host lane D).
    takeControl: () =>
      err({
        type: 'runtime-unavailable',
        message: 'Session control is not available on this host',
      }),
    uploadImage: async () =>
      err({
        type: 'upload-unavailable',
        message: 'Image upload is not available on this host',
      }),
    output: (key) => runtime.outputLog(key),
    sessions: runtime.sessionsLiveModel,
    agentStates: runtime.agentStatesLiveModel,
  });
}

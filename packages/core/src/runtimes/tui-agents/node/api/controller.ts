import { createController } from '@emdash/wire/rpc';
import { tuiAgentsContract } from '#runtimes/tui-agents/api';
import type { TuiAgentsRuntime } from '#runtimes/tui-agents/node/runtime/runtime';
import { createTuiAgentsProcedures } from './procedures';

export function createTuiAgentsController(runtime: TuiAgentsRuntime) {
  const procedures = createTuiAgentsProcedures(runtime);
  return createController(tuiAgentsContract, {
    ...procedures,
    takeControl: (input) => runtime.takeControl(input),
    uploadImage: ({ conversationId }, file) => runtime.uploadImage(conversationId, file),
    output: (key) => runtime.outputLog(key),
    sessions: runtime.sessionsLiveModel,
    agentStates: runtime.agentStatesLiveModel,
  });
}

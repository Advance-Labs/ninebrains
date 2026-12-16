import { err } from '@emdash/shared';
import { createController } from '@emdash/wire/rpc';
import { terminalsContract } from '#runtimes/terminals/api';
import type { TerminalsRuntime } from '#runtimes/terminals/node/runtime/runtime';

export function createTerminalsController(runtime: TerminalsRuntime) {
  return createController(terminalsContract, {
    start: (input) => runtime.start(input),
    getShellAvailability: () => runtime.getShellAvailability(),
    output: (key) => runtime.outputLog(key),
    sessions: runtime.sessionsHost,
    devServers: runtime.devServersHost,
    sendInput: ({ key, data }) => runtime.sendInput(key, data),
    resize: ({ key, cols, rows }) => runtime.resize(key, cols, rows),
    // Ninebrains: stubs until the host side of session control lands (shared-host lane D).
    takeControl: () =>
      err({
        type: 'terminal-runtime-error',
        message: 'Session control is not available on this host',
      }),
    uploadImage: async () =>
      err({
        type: 'upload-unavailable',
        message: 'Image upload is not available on this host',
      }),
    kill: ({ key }) => runtime.kill(key),
    killTmuxSessions: (input) => runtime.killTmuxSessions(input),
  });
}

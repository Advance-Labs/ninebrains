import {
  defineContract,
  fallible,
  liveLog,
  liveModel,
  liveState,
  uploadFile,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import {
  SESSION_IMAGE_MAX_BYTES,
  SESSION_IMAGE_MIME_TYPES,
  sessionImageUploadErrorSchema,
  sessionImageUploadResultSchema,
} from '#primitives/session-control/api';
import { terminalShellAvailabilityListSchema } from '#primitives/terminal-shell/api';
import {
  startTerminalInputSchema,
  killTmuxSessionsInputSchema,
  shellAvailabilityFailedErrorSchema,
  terminalControlInputSchema,
  terminalDataInputSchema,
  terminalDevServerListSchema,
  terminalKeySchema,
  terminalNotFoundErrorSchema,
  terminalResizeInputSchema,
  terminalRuntimeErrorSchema,
  terminalSessionListSchema,
  terminalStartFailedErrorSchema,
  terminalTakeControlErrorSchema,
  terminalTakeControlInputSchema,
} from './schemas';

export const terminalsContract = defineContract({
  start: fallible({
    input: startTerminalInputSchema,
    data: z.void(),
    error: terminalStartFailedErrorSchema,
  }),
  getShellAvailability: fallible({
    input: z.void().optional(),
    data: terminalShellAvailabilityListSchema,
    error: shellAvailabilityFailedErrorSchema,
  }),
  output: liveLog({
    key: terminalKeySchema,
  }),
  sessions: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: terminalSessionListSchema }),
    },
  }),
  devServers: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: terminalDevServerListSchema }),
    },
  }),
  sendInput: fallible({
    input: terminalDataInputSchema,
    data: z.void(),
    error: terminalNotFoundErrorSchema,
  }),
  resize: fallible({
    input: terminalResizeInputSchema,
    data: z.void(),
    error: terminalNotFoundErrorSchema,
  }),
  /** Makes the viewer the controller and resizes to its size, as one step. Never refused. */
  takeControl: fallible({
    input: terminalTakeControlInputSchema,
    data: z.void(),
    error: terminalTakeControlErrorSchema,
  }),
  /**
   * Stores an image pasted into this session's terminal and returns its absolute path on the
   * host. The host picks the file name and removes the file with the session.
   */
  uploadImage: uploadFile({
    input: terminalControlInputSchema,
    accept: SESSION_IMAGE_MIME_TYPES,
    maxSize: SESSION_IMAGE_MAX_BYTES,
    result: sessionImageUploadResultSchema,
    error: sessionImageUploadErrorSchema,
  }),
  kill: fallible({
    input: terminalControlInputSchema,
    data: z.void(),
    error: terminalNotFoundErrorSchema,
  }),
  killTmuxSessions: fallible({
    input: killTmuxSessionsInputSchema,
    data: z.void(),
    error: terminalRuntimeErrorSchema,
  }),
});

export type TerminalsContract = typeof terminalsContract;

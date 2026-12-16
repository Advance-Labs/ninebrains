import { hostRefSchema } from '@emdash/core/primitives/host/api';
import {
  SESSION_IMAGE_MAX_BYTES,
  SESSION_IMAGE_MIME_TYPES,
  sessionImageUploadErrorSchema,
  sessionImageUploadResultSchema,
  sessionViewerSchema,
} from '@emdash/core/primitives/session-control/api';
import {
  terminalShellAvailabilityListSchema,
  terminalShellIdSchema,
} from '@emdash/core/primitives/terminal-shell/api';
import {
  terminalErrorSchema,
  terminalSessionListSchema,
  terminalSizeSchema,
} from '@emdash/core/runtimes/terminals/api';
import { runtimeResolveErrorSchema } from '@emdash/core/services/runtime-broker/api';
import {
  defineContract,
  eventStream,
  fallible,
  liveLog,
  liveModel,
  liveState,
  uploadFile,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import { projectAttachmentErrorSchema } from '@core/features/projects/api/attachments';
import { sharedHostWriteErrorSchema } from '@core/primitives/shared-host/api';

export const terminalRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  ssh: z.boolean().optional(),
  shellId: terminalShellIdSchema,
  name: z.string(),
});

export const terminalCreateInputSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  name: z.string(),
  shell: terminalShellIdSchema.optional(),
  initialSize: terminalSizeSchema.optional(),
  viewer: sessionViewerSchema.optional(),
});

export const terminalTaskInputSchema = z.object({
  projectId: z.string(),
  taskId: z.string(),
});

export const terminalDeleteInputSchema = terminalTaskInputSchema.extend({
  terminalId: z.string(),
});

export const terminalHydrateInputSchema = terminalDeleteInputSchema.extend({
  initialSize: terminalSizeSchema.optional(),
  viewer: sessionViewerSchema.optional(),
});

export const terminalRenameInputSchema = z.object({
  terminalId: z.string(),
  name: z.string(),
});

export const terminalHydrateResultSchema = z.object({
  key: z.object({
    workspaceId: z.string(),
    terminalId: z.string(),
  }),
  /** `terminalSessionKey` of this terminal; look it up with `findTerminalSession`. */
  sessionKey: z.string(),
});

export const terminalCreateResultSchema = z.object({
  terminal: terminalRecordSchema,
  key: terminalHydrateResultSchema.shape.key,
  sessionKey: terminalHydrateResultSchema.shape.sessionKey,
});

export const terminalRuntimeKeySchema = terminalHydrateResultSchema.shape.key;

export const terminalRuntimeDataInputSchema = terminalRuntimeKeySchema.extend({
  data: z.string(),
});

export const terminalRuntimeResizeInputSchema = terminalRuntimeKeySchema
  .merge(terminalSizeSchema)
  .extend({ viewer: sessionViewerSchema.optional() });

export const terminalRuntimeTakeControlInputSchema = terminalRuntimeKeySchema
  .merge(terminalSizeSchema)
  .extend({ viewer: sessionViewerSchema });

export const terminalShellAvailabilityInputSchema = z.object({
  host: hostRefSchema,
});

/** Failures the desktop slice itself produces while resolving terminal context. */
export const terminalSliceContextErrorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('missing-terminal'), message: z.string() }),
  z.object({ type: z.literal('missing-task'), message: z.string() }),
  z.object({ type: z.literal('missing-workspace'), message: z.string() }),
  z.object({ type: z.literal('missing-project'), message: z.string() }),
  /** Catch-all for unexpected wire failures surfaced by the slice. */
  z.object({ type: z.literal('terminal-wire-error'), message: z.string() }),
]);
export type TerminalSliceContextError = z.infer<typeof terminalSliceContextErrorSchema>;

export const terminalSliceErrorSchema = z.union([
  projectAttachmentErrorSchema,
  runtimeResolveErrorSchema,
  terminalErrorSchema,
  terminalSliceContextErrorSchema,
  sharedHostWriteErrorSchema,
]);

/** The task's terminal list changed for a reason other than a call from this window. */
export const terminalsChangedEventSchema = terminalTaskInputSchema;

export const terminalsDomain = 'terminals' as const;

export const terminalsContract = defineContract({
  events: eventStream({
    key: z.void(),
    event: terminalsChangedEventSchema,
  }),
  list: fallible({
    input: terminalTaskInputSchema,
    data: z.array(terminalRecordSchema),
    error: terminalSliceErrorSchema,
  }),
  create: fallible({
    input: terminalCreateInputSchema,
    data: terminalCreateResultSchema,
    error: terminalSliceErrorSchema,
  }),
  delete: fallible({
    input: terminalDeleteInputSchema,
    data: z.void(),
    error: terminalSliceErrorSchema,
  }),
  rename: fallible({
    input: terminalRenameInputSchema,
    data: z.void(),
    error: terminalSliceErrorSchema,
  }),
  hydrate: fallible({
    input: terminalHydrateInputSchema,
    data: terminalHydrateResultSchema,
    error: terminalSliceErrorSchema,
  }),
  getShellAvailability: fallible({
    input: terminalShellAvailabilityInputSchema,
    data: terminalShellAvailabilityListSchema,
    error: terminalSliceErrorSchema,
  }),
  output: liveLog({
    key: terminalRuntimeKeySchema,
  }),
  sendInput: fallible({
    input: terminalRuntimeDataInputSchema,
    data: z.void(),
    error: terminalSliceErrorSchema,
  }),
  resize: fallible({
    input: terminalRuntimeResizeInputSchema,
    data: z.void(),
    error: terminalSliceErrorSchema,
  }),
  takeControl: fallible({
    input: terminalRuntimeTakeControlInputSchema,
    data: z.void(),
    error: terminalSliceErrorSchema,
  }),
  uploadImage: uploadFile({
    input: terminalRuntimeKeySchema,
    accept: SESSION_IMAGE_MIME_TYPES,
    maxSize: SESSION_IMAGE_MAX_BYTES,
    result: sessionImageUploadResultSchema,
    error: z.union([terminalSliceErrorSchema, sessionImageUploadErrorSchema]),
  }),
  /** Every live terminal session on the workspace's host, for `controller` and published size. */
  sessions: liveModel({
    key: z.object({ workspaceId: z.string() }),
    states: { list: liveState({ data: terminalSessionListSchema }) },
  }),
  kill: fallible({
    input: terminalRuntimeKeySchema,
    data: z.void(),
    error: terminalSliceErrorSchema,
  }),
});

export type TerminalsContract = typeof terminalsContract;
export type TerminalCreateResult = z.infer<typeof terminalCreateResultSchema>;
export type TerminalHydrateResult = z.infer<typeof terminalHydrateResultSchema>;
export type TerminalRuntimeKey = z.infer<typeof terminalRuntimeKeySchema>;
export type TerminalSliceError = z.infer<typeof terminalSliceErrorSchema>;

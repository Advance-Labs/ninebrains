import { defineContract, fallible, liveModel, liveState } from '@emdash/wire/rpc';
import { z } from 'zod';
import { catalogErrorSchema } from './errors';
import {
  catalogConversationLinkSchema,
  catalogProjectSchema,
  catalogSnapshotSchema,
  catalogTaskSchema,
  catalogTerminalSchema,
  createProjectInputSchema,
  createTaskInputSchema,
  createTerminalInputSchema,
  importBatchInputSchema,
  importBatchResultSchema,
  removeInputSchema,
  updateProjectInputSchema,
  updateTaskInputSchema,
  updateTerminalInputSchema,
} from './schemas';

/**
 * Projects, tasks and terminal names shared by every desktop on this host (ADR 0009). The host is
 * the only writer, and `records` is the only read path. Semantics live in `./operations`.
 */
export const catalogContract = defineContract({
  records: liveModel({
    key: z.void().optional(),
    states: { snapshot: liveState({ data: catalogSnapshotSchema }) },
  }),
  importBatch: fallible({
    input: importBatchInputSchema,
    data: importBatchResultSchema,
    error: catalogErrorSchema,
  }),
  createProject: fallible({
    input: createProjectInputSchema,
    data: catalogProjectSchema,
    error: catalogErrorSchema,
  }),
  updateProject: fallible({
    input: updateProjectInputSchema,
    data: catalogProjectSchema,
    error: catalogErrorSchema,
  }),
  createTask: fallible({
    input: createTaskInputSchema,
    data: catalogTaskSchema,
    error: catalogErrorSchema,
  }),
  updateTask: fallible({
    input: updateTaskInputSchema,
    data: catalogTaskSchema,
    error: catalogErrorSchema,
  }),
  createTerminal: fallible({
    input: createTerminalInputSchema,
    data: catalogTerminalSchema,
    error: catalogErrorSchema,
  }),
  updateTerminal: fallible({
    input: updateTerminalInputSchema,
    data: catalogTerminalSchema,
    error: catalogErrorSchema,
  }),
  linkConversation: fallible({
    input: catalogConversationLinkSchema,
    data: catalogConversationLinkSchema,
    error: catalogErrorSchema,
  }),
  remove: fallible({
    input: removeInputSchema,
    data: z.void(),
    error: catalogErrorSchema,
  }),
});

export type CatalogContract = typeof catalogContract;

import { z } from 'zod';

export const catalogKindSchema = z.enum(['project', 'task', 'terminal', 'conversation-link']);
export type CatalogKind = z.infer<typeof catalogKindSchema>;

/** Timestamps are Unix milliseconds. */
const recordBase = {
  id: z.string().min(1),
  createdAt: z.number().int(),
  /** Host clock. */
  updatedAt: z.number().int(),
  /** Starts at 1; +1 on each accepted change. */
  revision: z.number().int().positive(),
};
const hostOwned = { updatedAt: true, revision: true } as const;

export const catalogProjectSchema = z.object({
  ...recordBase,
  /** Unique among live projects. */
  repositoryWorkspaceId: z.string().min(1),
  name: z.string().min(1),
});
export type CatalogProject = z.infer<typeof catalogProjectSchema>;

export const catalogTaskSchema = z.object({
  ...recordBase,
  projectId: z.string().min(1),
  name: z.string().min(1),
  /** Opaque to the host. */
  status: z.string().min(1),
  statusChangedAt: z.number().int(),
  isPinned: z.boolean(),
  archivedAt: z.number().int().nullable(),
  /** Opaque versioned JSON. */
  linkedIssue: z.unknown().nullable(),
  /** Null until the worktree exists. */
  workspaceId: z.string().nullable(),
  /** 'task' | 'automation-run' today. */
  type: z.string().min(1),
  automationRunId: z.string().nullable(),
});
export type CatalogTask = z.infer<typeof catalogTaskSchema>;

export const catalogTerminalSchema = z.object({
  ...recordBase,
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  name: z.string().min(1),
  shellId: z.string().min(1),
});
export type CatalogTerminal = z.infer<typeof catalogTerminalSchema>;

/** Which task a conversation belongs to. Keyed by `conversationId`; has no revision. */
export const catalogConversationLinkSchema = z.object({
  conversationId: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  isInitialConversation: z.boolean(),
});
export type CatalogConversationLink = z.infer<typeof catalogConversationLinkSchema>;

/** One state, so a reader never sees a task without its project. */
export const catalogSnapshotSchema = z.object({
  /** Created once and stored with the data, so a wiped host is recognizable. */
  hostId: z.uuid(),
  projects: z.record(z.string(), catalogProjectSchema),
  tasks: z.record(z.string(), catalogTaskSchema),
  terminals: z.record(z.string(), catalogTerminalSchema),
  conversationLinks: z.record(z.string(), catalogConversationLinkSchema),
});
export type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>;

export const createProjectInputSchema = catalogProjectSchema.omit(hostOwned);
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

const importedTaskSchema = catalogTaskSchema.omit(hostOwned);

export const createTaskInputSchema = importedTaskSchema.extend({
  /** Written in the same transaction. Each must name this task and its project. */
  conversationLinks: z.array(catalogConversationLinkSchema),
});
export type CreateTaskInput = z.infer<typeof createTaskInputSchema>;

export const createTerminalInputSchema = catalogTerminalSchema.omit(hostOwned);
export type CreateTerminalInput = z.infer<typeof createTerminalInputSchema>;

export const updateProjectInputSchema = z.object({
  id: z.string().min(1),
  patch: catalogProjectSchema.pick({ name: true }).partial(),
});
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;

export const updateTaskInputSchema = z.object({
  id: z.string().min(1),
  patch: catalogTaskSchema
    .pick({
      name: true,
      status: true,
      isPinned: true,
      archivedAt: true,
      linkedIssue: true,
      workspaceId: true,
    })
    .partial(),
});
export type UpdateTaskInput = z.infer<typeof updateTaskInputSchema>;

export const updateTerminalInputSchema = z.object({
  id: z.string().min(1),
  patch: catalogTerminalSchema.pick({ name: true }).partial(),
});
export type UpdateTerminalInput = z.infer<typeof updateTerminalInputSchema>;

export const catalogRecordRefSchema = z.object({
  kind: catalogKindSchema,
  /** The record id; for a conversation link, its `conversationId`. */
  id: z.string().min(1),
});
export type CatalogRecordRef = z.infer<typeof catalogRecordRefSchema>;

export const removeInputSchema = catalogRecordRefSchema;
export type RemoveInput = z.infer<typeof removeInputSchema>;

export const importBatchInputSchema = z.object({
  projects: z.array(createProjectInputSchema),
  /** Links travel in `conversationLinks`, not on the task. */
  tasks: z.array(importedTaskSchema),
  terminals: z.array(createTerminalInputSchema),
  conversationLinks: z.array(catalogConversationLinkSchema),
});
export type ImportBatchInput = z.infer<typeof importBatchInputSchema>;

export const importBatchResultSchema = z.object({
  /** Imported id to host id, for every project the host accepted, unchanged ids included. */
  projectIds: z.record(z.string(), z.string()),
  /** Items refused because they, or a parent, were deleted on the host. */
  skippedDeleted: z.array(catalogRecordRefSchema),
});
export type ImportBatchResult = z.infer<typeof importBatchResultSchema>;

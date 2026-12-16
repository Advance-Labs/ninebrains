import { sql } from 'drizzle-orm';
import { check, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** One row. Stored with the data so that losing the data also loses the identity. */
export const catalogIdentity = sqliteTable(
  'catalog_identity',
  {
    id: integer('id').primaryKey(),
    hostId: text('host_id').notNull(),
  },
  (table) => [check('catalog_identity_single_row', sql`${table.id} = 1`)]
);

export const catalogProjects = sqliteTable('catalog_projects', {
  id: text('id').primaryKey(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  revision: integer('revision').notNull(),
  repositoryWorkspaceId: text('repository_workspace_id').notNull().unique(),
  name: text('name').notNull(),
});

export const catalogTasks = sqliteTable(
  'catalog_tasks',
  {
    id: text('id').primaryKey(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    revision: integer('revision').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => catalogProjects.id),
    name: text('name').notNull(),
    status: text('status').notNull(),
    statusChangedAt: integer('status_changed_at').notNull(),
    isPinned: integer('is_pinned', { mode: 'boolean' }).notNull(),
    archivedAt: integer('archived_at'),
    /** JSON the desktops version themselves. The host stores it as given and never reads it. */
    linkedIssue: text('linked_issue'),
    workspaceId: text('workspace_id'),
    type: text('type').notNull(),
    automationRunId: text('automation_run_id'),
  },
  (table) => [index('catalog_tasks_project_idx').on(table.projectId)]
);

export const catalogTerminals = sqliteTable(
  'catalog_terminals',
  {
    id: text('id').primaryKey(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    revision: integer('revision').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => catalogProjects.id),
    taskId: text('task_id')
      .notNull()
      .references(() => catalogTasks.id),
    name: text('name').notNull(),
    shellId: text('shell_id').notNull(),
  },
  (table) => [
    index('catalog_terminals_project_idx').on(table.projectId),
    index('catalog_terminals_task_idx').on(table.taskId),
  ]
);

export const catalogConversationLinks = sqliteTable(
  'catalog_conversation_links',
  {
    conversationId: text('conversation_id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => catalogProjects.id),
    taskId: text('task_id')
      .notNull()
      .references(() => catalogTasks.id),
    isInitialConversation: integer('is_initial_conversation', { mode: 'boolean' }).notNull(),
  },
  (table) => [
    index('catalog_conversation_links_project_idx').on(table.projectId),
    index('catalog_conversation_links_task_idx').on(table.taskId),
  ]
);

/** Deleted ids, kept forever so that a late create cannot revive one. */
export const catalogTombstones = sqliteTable(
  'catalog_tombstones',
  {
    kind: text('kind', { enum: ['project', 'task', 'terminal', 'conversation-link'] }).notNull(),
    id: text('id').notNull(),
    deletedAt: integer('deleted_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.id] })]
);

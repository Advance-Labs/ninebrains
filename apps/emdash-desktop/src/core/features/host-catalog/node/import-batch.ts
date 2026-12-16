import type { CatalogSnapshot, ImportBatchInput } from '@emdash/core/runtimes/catalog/api';
import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import {
  conversationRegistryTable as conversations,
  liveConversations,
} from '@core/features/conversations/api/node/registry';
import {
  liveWorkspaces,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, tasks, terminals } from '@core/services/app-db/node/schema';
import { readHiddenProjectIds, type SeenRecords } from './catalog-state';
import { textToMillis } from './catalog-time';

const UNNAMED = 'Untitled';

/**
 * Everything this computer knows about one host's projects, in catalog form. Every child names a
 * parent that is in the same batch or in `onHost`, because one unknown parent makes the host refuse
 * the whole batch. Hidden
 * projects are included; rows already being deleted are not. A project whose repository is not
 * tracked here is only included when it is in `alsoProjects`.
 */
export function buildImportBatch(
  db: AppDb,
  connectionId: string,
  alsoProjects: ReadonlySet<string> = new Set(),
  onHost: CatalogSnapshot['projects'] = {}
): ImportBatchInput {
  const hidden = readHiddenProjectIds(db);
  const projectRows = db
    .select({ project: projects })
    .from(projects)
    .leftJoin(workspaces, eq(workspaces.id, projects.repositoryWorkspaceId))
    .where(
      or(
        and(
          eq(workspaces.location, 'remote'),
          eq(workspaces.sshConnectionId, connectionId),
          liveWorkspaces()
        ),
        inArray(projects.id, [...alsoProjects])
      )
    )
    .all()
    .map((row) => row.project)
    .filter((project) => project.deletedAt === null || hidden.has(project.id))
    // Without a repository the project itself cannot be sent, so its children need the host's copy.
    .filter((project) => project.repositoryWorkspaceId || Object.hasOwn(onHost, project.id));
  const projectIds = projectRows.map((project) => project.id);
  const taskRows = db
    .select()
    .from(tasks)
    .where(and(inArray(tasks.projectId, projectIds), isNull(tasks.deletedAt)))
    .all();
  const projectByTask = new Map(taskRows.map((task) => [task.id, task.projectId]));
  const terminalRows = db
    .select()
    .from(terminals)
    .where(inArray(terminals.projectId, projectIds))
    .all();
  const conversationRows = db
    .select({
      id: conversations.id,
      taskId: conversations.taskId,
      isInitialConversation: conversations.isInitialConversation,
    })
    .from(conversations)
    .where(
      and(
        isNotNull(conversations.taskId),
        isNull(conversations.deletionTombstone),
        liveConversations()
      )
    )
    .all();

  return {
    projects: projectRows.flatMap((project) =>
      project.repositoryWorkspaceId
        ? [
            {
              id: project.id,
              repositoryWorkspaceId: project.repositoryWorkspaceId,
              name: project.name || UNNAMED,
              createdAt: textToMillis(project.createdAt),
            },
          ]
        : []
    ),
    tasks: taskRows.map((task) => ({
      id: task.id,
      projectId: task.projectId,
      name: task.name || UNNAMED,
      status: task.status,
      statusChangedAt: textToMillis(task.statusChangedAt),
      isPinned: task.isPinned === 1,
      archivedAt: task.archivedAt === null ? null : textToMillis(task.archivedAt),
      linkedIssue: task.linkedIssue,
      workspaceId: task.workspaceId,
      type: task.type,
      automationRunId: task.automationRunId,
      createdAt: textToMillis(task.createdAt),
    })),
    terminals: terminalRows.flatMap((terminal) => {
      const projectId = projectByTask.get(terminal.taskId);
      return projectId
        ? [
            {
              id: terminal.id,
              projectId,
              taskId: terminal.taskId,
              name: terminal.name || UNNAMED,
              shellId: terminal.shellId,
              createdAt: textToMillis(terminal.createdAt),
            },
          ]
        : [];
    }),
    conversationLinks: conversationRows.flatMap(({ id, taskId, isInitialConversation }) => {
      const projectId = taskId ? projectByTask.get(taskId) : undefined;
      return taskId && projectId
        ? [
            {
              conversationId: id,
              projectId,
              taskId,
              isInitialConversation: isInitialConversation === true,
            },
          ]
        : [];
    }),
  };
}

/**
 * The rows we have for these records, with the parents the host needs to accept them. Sent to a
 * host that no longer shows them: it names the ones it deleted and takes back the ones it lost.
 * Rows that cannot be sent are left out, so nothing confirms their deletion and they stay here.
 */
export function buildMissingBatch(
  db: AppDb,
  connectionId: string,
  missing: SeenRecords,
  seenProjects: ReadonlySet<string>,
  onHost: CatalogSnapshot['projects']
): ImportBatchInput {
  const all = buildImportBatch(db, connectionId, seenProjects, onHost);
  const terminals = all.terminals.filter(({ id }) => missing.terminal.has(id));
  const conversationLinks = all.conversationLinks.filter(({ conversationId }) =>
    missing['conversation-link'].has(conversationId)
  );
  const taskIds = new Set([...terminals, ...conversationLinks].map(({ taskId }) => taskId));
  const tasks = all.tasks.filter(({ id }) => missing.task.has(id) || taskIds.has(id));
  const projectIds = new Set(tasks.map(({ projectId }) => projectId));
  const projects = all.projects.filter(({ id }) => missing.project.has(id) || projectIds.has(id));
  return { projects, tasks, terminals, conversationLinks };
}

/** True when the batch holds a record the host has never shown us. */
export function hasUnseenRecords(batch: ImportBatchInput, seen: SeenRecords): boolean {
  return (
    batch.projects.some(({ id }) => !seen.project.has(id)) ||
    batch.tasks.some(({ id }) => !seen.task.has(id)) ||
    batch.terminals.some(({ id }) => !seen.terminal.has(id)) ||
    batch.conversationLinks.some(
      ({ conversationId }) => !seen['conversation-link'].has(conversationId)
    )
  );
}

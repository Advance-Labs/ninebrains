import type {
  CatalogKind,
  CatalogProject,
  CatalogRecordRef,
  CatalogSnapshot,
  CatalogTask,
} from '@emdash/core/runtimes/catalog/api';
import { and, eq, isNotNull, isNull, ne } from 'drizzle-orm';
import {
  conversationRegistryTable as conversations,
  createConversationRegistry,
} from '@core/features/conversations/api/node/registry';
import {
  createWorkspaceRegistry,
  liveWorkspaces,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import { linkedIssue } from '@core/primitives/linked-issues/api';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import {
  hostCatalogHiddenProjects,
  projects,
  tasks,
  terminals,
  type TaskRow,
} from '@core/services/app-db/node/schema';
import {
  addSeenRecords,
  readHiddenProjectIds,
  readSeenRecords,
  removeSeenRecords,
  snapshotRefs,
} from './catalog-state';
import { millisToText, textToMillis } from './catalog-time';
import type { HoldReason } from './local-writes';
import { mergeProject } from './merge-project';
import { indexTasks } from './search-mirror';

export type ApplyCatalogSnapshotInput = {
  db: AppDb;
  connectionId: string;
  /** Only a snapshot from a host this computer has finished importing into. */
  snapshot: CatalogSnapshot;
  /** Records a local operation is still writing or deleting; see `LocalWrites`. */
  isHeld?: (kind: CatalogKind, id: string, reason: HoldReason) => boolean;
  /**
   * Records the host says were deleted. Others that are gone from the snapshot keep their rows: a
   * catalog restored from a backup has lost them too. Null when the host could not be asked, and
   * then nothing is removed.
   */
  confirmedDeletions: readonly CatalogRecordRef[] | null;
  /** When this app started. A project deletion from before then is no longer running. */
  startedAt: number;
  now?: () => number;
};

type ChildRef = { id: string; projectId: string };
type TaskRef = { projectId: string; taskId: string };

export type AppliedCatalogChanges = {
  createdProjects: string[];
  renamedProjects: { id: string; name: string }[];
  removedProjects: string[];
  mergedProjects: { from: string; to: string }[];
  changedTasks: ChildRef[];
  removedTasks: ChildRef[];
  /** Tasks whose list of terminals changed. */
  changedTerminals: TaskRef[];
  linkedConversations: string[];
  unlinkedConversations: string[];
  /** Linked conversations that are not mirrored yet. Apply again when one arrives. */
  waitingConversations: string[];
  /** Shown projects whose repository is not mirrored yet, so nothing can list them. */
  projectsWithoutRepository: string[];
};

/**
 * Makes this computer's rows for one host match its catalog, in one transaction. It only writes
 * SQLite: no session is stopped and no worktree touched, because the host owns both and has
 * already acted. Idempotent, so any later delivery or retry repairs an earlier one.
 */
export function applyCatalogSnapshot(input: ApplyCatalogSnapshotInput): AppliedCatalogChanges {
  return input.db.transaction((tx) => new SnapshotApplier(input, tx).run());
}

class SnapshotApplier {
  private readonly changes: AppliedCatalogChanges = {
    createdProjects: [],
    renamedProjects: [],
    removedProjects: [],
    mergedProjects: [],
    changedTasks: [],
    removedTasks: [],
    changedTerminals: [],
    linkedConversations: [],
    unlinkedConversations: [],
    waitingConversations: [],
    projectsWithoutRepository: [],
  };
  private readonly snapshot: CatalogSnapshot;
  private readonly heldFor: NonNullable<ApplyCatalogSnapshotInput['isHeld']>;
  private readonly now: number;

  constructor(
    private readonly input: ApplyCatalogSnapshotInput,
    private readonly tx: DrizzleTx
  ) {
    this.snapshot = input.snapshot;
    this.heldFor = input.isHeld ?? (() => false);
    this.now = (input.now ?? Date.now)();
  }

  run(): AppliedCatalogChanges {
    const { connectionId } = this.input;
    const seen = readSeenRecords(this.tx, connectionId);

    for (const project of Object.values(this.snapshot.projects)) {
      this.applyProject(project, seen.project.has(project.id));
    }
    for (const task of Object.values(this.snapshot.tasks)) this.applyTask(task);
    this.applyTerminals();
    this.applyLinks();

    const confirmed = this.input.confirmedDeletions;
    const confirmedKeys = new Set((confirmed ?? []).map(({ kind, id }) => `${kind}:${id}`));
    const missing: CatalogRecordRef[] = [];
    const sweep = (kind: CatalogKind, present: object, remove: (id: string) => boolean) => {
      for (const id of seen[kind]) {
        if (Object.hasOwn(present, id) || this.heldFor(kind, id, 'remove')) continue;
        if (!confirmedKeys.has(`${kind}:${id}`) && this.isInUse(kind, id)) continue;
        if (remove(id)) missing.push({ kind, id });
      }
    };
    if (confirmed) {
      sweep('conversation-link', this.snapshot.conversationLinks, (id) => this.unlink(id));
      sweep('terminal', this.snapshot.terminals, (id) => this.removeTerminal(id));
      sweep('task', this.snapshot.tasks, (id) => this.removeTask(id));
      sweep('project', this.snapshot.projects, (id) => this.removeProject(id));
    }
    removeSeenRecords(this.tx, connectionId, missing);
    addSeenRecords(
      this.tx,
      connectionId,
      snapshotRefs(this.snapshot).filter(({ kind, id }) => !seen[kind].has(id))
    );

    indexTasks(
      this.tx,
      this.changes.changedTasks.map((task) => task.id)
    );
    this.changes.projectsWithoutRepository = this.findProjectsWithoutRepository();
    return this.changes;
  }

  private applyProject(project: CatalogProject, seen: boolean): void {
    const { tx, changes } = this;
    // The same repository under a local id: created here before this host shared its catalog.
    const twin = tx
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.repositoryWorkspaceId, project.repositoryWorkspaceId),
          ne(projects.id, project.id),
          isNull(projects.deletedAt)
        )
      )
      .get();
    if (twin) {
      mergeProject(this.input.db, tx, twin.id, project.id, this.now);
      changes.mergedProjects.push({ from: twin.id, to: project.id });
    }

    if (!this.isHidden(project.id)) this.trackWorkspace(project.repositoryWorkspaceId);
    const row = tx.select().from(projects).where(eq(projects.id, project.id)).get();
    if (!row) {
      if (this.isHeld('project', project.id)) return;
      tx.insert(projects)
        .values({
          id: project.id,
          name: project.name,
          repositoryWorkspaceId: project.repositoryWorkspaceId,
          createdAt: millisToText(project.createdAt),
          updatedAt: millisToText(project.updatedAt),
        })
        .run();
      changes.createdProjects.push(project.id);
      return;
    }
    const hidden = this.isHidden(project.id);
    // `deletedAt` without a hidden mark is a local delete: in progress if the host has shown us
    // this project and it began in this run of the app. Otherwise it is a leftover that the host
    // contradicts, for example from a crash before the deletion reached it.
    if (
      row.deletedAt !== null &&
      !hidden &&
      seen &&
      textToMillis(row.deletedAt) >= this.input.startedAt
    ) {
      return;
    }
    const revived = row.deletedAt !== null && !hidden;
    const renamed = row.name !== project.name;
    if (!revived && !renamed && row.repositoryWorkspaceId === project.repositoryWorkspaceId) {
      return;
    }
    tx.update(projects)
      .set({
        name: project.name,
        repositoryWorkspaceId: project.repositoryWorkspaceId,
        updatedAt: millisToText(project.updatedAt),
        ...(revived ? { deletedAt: null } : {}),
      })
      .where(eq(projects.id, project.id))
      .run();
    if (hidden) return;
    if (revived) changes.createdProjects.push(project.id);
    else changes.renamedProjects.push({ id: project.id, name: project.name });
  }

  private isHeld(kind: CatalogKind, id: string): boolean {
    return this.heldFor(kind, id, 'create') || this.heldFor(kind, id, 'remove');
  }

  private applyTask(task: CatalogTask): void {
    const { tx } = this;
    const row = tx.select().from(tasks).where(eq(tasks.id, task.id)).get();
    if (!row) {
      if (this.isHeld('task', task.id) || !this.hasProject(task.projectId)) return;
      // Each computer adopts an automation run under its own task id. Keep ours.
      if (task.automationRunId && this.hasTaskForRun(task.automationRunId)) return;
    }
    const values = mirroredTaskValues(task, row);
    if (!row) {
      tx.insert(tasks)
        .values({
          ...values,
          id: task.id,
          type: task.type,
          automationRunId: task.automationRunId,
          createdAt: millisToText(task.createdAt),
          updatedAt: millisToText(task.updatedAt),
        })
        .run();
    } else {
      if (row.deletedAt !== null || !this.hasProject(task.projectId)) return;
      if (sameTask(row, values)) return;
      tx.update(tasks)
        .set({ ...values, updatedAt: millisToText(task.updatedAt) })
        .where(eq(tasks.id, task.id))
        .run();
    }
    if (task.workspaceId && task.workspaceId !== row?.workspaceId) {
      this.trackWorkspace(task.workspaceId);
    }
    this.changes.changedTasks.push({ id: task.id, projectId: task.projectId });
  }

  private applyTerminals(): void {
    const { tx } = this;
    for (const terminal of Object.values(this.snapshot.terminals)) {
      const row = tx.select().from(terminals).where(eq(terminals.id, terminal.id)).get();
      if (!row) {
        if (this.isHeld('terminal', terminal.id) || !this.hasTask(terminal.taskId)) continue;
        tx.insert(terminals)
          .values({
            id: terminal.id,
            projectId: terminal.projectId,
            taskId: terminal.taskId,
            name: terminal.name,
            shellId: terminal.shellId as (typeof terminals.$inferInsert)['shellId'],
            createdAt: millisToText(terminal.createdAt),
            updatedAt: millisToText(terminal.updatedAt),
          })
          .run();
      } else {
        if (row.name === terminal.name && row.projectId === terminal.projectId) continue;
        tx.update(terminals)
          .set({
            name: terminal.name,
            projectId: terminal.projectId,
            updatedAt: millisToText(terminal.updatedAt),
          })
          .where(eq(terminals.id, terminal.id))
          .run();
      }
      this.changes.changedTerminals.push({
        projectId: terminal.projectId,
        taskId: terminal.taskId,
      });
    }
  }

  private applyLinks(): void {
    const registry = createConversationRegistry(this.input.db);
    for (const link of Object.values(this.snapshot.conversationLinks)) {
      const row = registry.getLive(link.conversationId, this.tx);
      if (!row) {
        this.changes.waitingConversations.push(link.conversationId);
        continue;
      }
      // Only a later snapshot, or the end of a hold, brings a missing task. Both apply again.
      if (!this.hasTask(link.taskId)) continue;
      if (
        row.taskId === link.taskId &&
        row.projectId === link.projectId &&
        (row.isInitialConversation === true) === link.isInitialConversation
      ) {
        continue;
      }
      registry.annotate(
        row.id,
        {
          projectId: link.projectId,
          taskId: link.taskId,
          isInitialConversation: link.isInitialConversation,
        },
        this.tx
      );
      this.changes.linkedConversations.push(row.id);
    }
  }

  private unlink(conversationId: string): boolean {
    const row = this.tx
      .select({ taskId: conversations.taskId, projectId: conversations.projectId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .get();
    // A local delete of the task still needs to find its conversations.
    if (row?.taskId && this.heldFor('task', row.taskId, 'remove')) return false;
    if (row && (row.taskId !== null || row.projectId !== null)) this.detachMirror(conversationId);
    return true;
  }

  /** The conversation stays on the host; only its place in our task list ends. */
  private detachMirror(conversationId: string): void {
    createConversationRegistry(this.input.db).annotate(
      conversationId,
      { taskId: null, projectId: null, isInitialConversation: false },
      this.tx
    );
    this.changes.unlinkedConversations.push(conversationId);
  }

  private removeTerminal(id: string): boolean {
    const row = this.tx.select().from(terminals).where(eq(terminals.id, id)).get();
    if (!row) return !this.heldFor('terminal', id, 'create');
    if (this.heldFor('task', row.taskId, 'remove')) return false;
    this.tx.delete(terminals).where(eq(terminals.id, id)).run();
    this.changes.changedTerminals.push({ projectId: row.projectId, taskId: row.taskId });
    return true;
  }

  private removeTask(id: string): boolean {
    const row = this.tx.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) return !this.heldFor('task', id, 'create');
    if (this.heldFor('project', row.projectId, 'remove')) return false;
    for (const conversation of this.tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.taskId, id))
      .all()) {
      this.detachMirror(conversation.id);
    }
    this.tx.delete(tasks).where(eq(tasks.id, id)).run();
    this.changes.removedTasks.push({ id, projectId: row.projectId });
    return true;
  }

  private removeProject(id: string): boolean {
    const row = this.tx.select().from(projects).where(eq(projects.id, id)).get();
    // Its row is about to be inserted; look again when the hold ends.
    if (!row && this.heldFor('project', id, 'create')) return false;
    if (row) {
      // `conversations.project_id` cascades. Those rows mirror the host and hold pending
      // deletions, so they must outlive the project.
      for (const conversation of this.tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.projectId, id))
        .all()) {
        this.detachMirror(conversation.id);
      }
      for (const task of this.tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.projectId, id))
        .all()) {
        this.changes.removedTasks.push({ id: task.id, projectId: id });
      }
      this.tx.delete(projects).where(eq(projects.id, id)).run();
      this.changes.removedProjects.push(id);
    }
    this.tx
      .delete(hostCatalogHiddenProjects)
      .where(eq(hostCatalogHiddenProjects.projectId, id))
      .run();
    return true;
  }

  /**
   * The workspace sync stops tracking a workspace that nothing here uses when its host record goes
   * away, and never starts again by itself. That happens after we delete our own project for a
   * repository, and while another computer recreates a worktree. A project or task that uses it now
   * needs it back.
   */
  private trackWorkspace(workspaceId: string): void {
    createWorkspaceRegistry(this.input.db).trackAgain(
      workspaceId,
      { location: 'remote', sshConnectionId: this.input.connectionId },
      this.tx
    );
  }

  /** False for a record we no longer have, or are already deleting: forgetting it loses nothing. */
  private isInUse(kind: CatalogKind, id: string): boolean {
    const { tx } = this;
    switch (kind) {
      case 'project': {
        const row = tx.select().from(projects).where(eq(projects.id, id)).get();
        return row !== undefined && (row.deletedAt === null || this.isHidden(id));
      }
      case 'task': {
        const row = tx.select().from(tasks).where(eq(tasks.id, id)).get();
        return (
          row !== undefined && row.deletedAt === null && this.isInUse('project', row.projectId)
        );
      }
      case 'terminal': {
        const row = tx.select().from(terminals).where(eq(terminals.id, id)).get();
        return row !== undefined && this.isInUse('task', row.taskId);
      }
      case 'conversation-link': {
        const row = createConversationRegistry(this.input.db).getLive(id, tx);
        if (!row?.taskId || row.deletionTombstone !== null) return false;
        return this.isInUse('task', row.taskId);
      }
    }
  }

  private hasProject(id: string): boolean {
    return (
      this.tx.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).get() !==
      undefined
    );
  }

  private hasTask(id: string): boolean {
    return this.tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id)).get() !== undefined;
  }

  private hasTaskForRun(automationRunId: string): boolean {
    return (
      this.tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.automationRunId, automationRunId), isNull(tasks.deletedAt)))
        .get() !== undefined
    );
  }

  private isHidden(projectId: string): boolean {
    return readHiddenProjectIds(this.tx).has(projectId);
  }

  private findProjectsWithoutRepository(): string[] {
    const mirrored = new Set(
      this.tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(liveWorkspaces(), isNotNull(workspaces.path)))
        .all()
        .map((row) => row.id)
    );
    return Object.values(this.snapshot.projects)
      .filter((project) => !mirrored.has(project.repositoryWorkspaceId))
      .map((project) => project.id);
  }
}

type MirroredTaskValues = Pick<
  TaskRow,
  | 'projectId'
  | 'name'
  | 'status'
  | 'statusChangedAt'
  | 'isPinned'
  | 'archivedAt'
  | 'linkedIssue'
  | 'workspaceId'
>;

/** Keeps our text for an unchanged time, so a format difference is never a change. */
function mirroredTaskValues(task: CatalogTask, row: TaskRow | undefined): MirroredTaskValues {
  const time = (value: number, current: string | null | undefined) =>
    current && textToMillis(current) === value ? current : millisToText(value);
  return {
    projectId: task.projectId,
    name: task.name,
    status: task.status,
    statusChangedAt: time(task.statusChangedAt, row?.statusChangedAt),
    isPinned: task.isPinned ? 1 : 0,
    archivedAt: task.archivedAt === null ? null : time(task.archivedAt, row?.archivedAt),
    linkedIssue: parseLinkedIssue(task.linkedIssue, row),
    // The host learns of a worktree after we do, and never takes one away from a task.
    workspaceId: task.workspaceId ?? row?.workspaceId ?? null,
  };
}

/** The host stores the issue without reading it, so a newer desktop may have written it. */
function parseLinkedIssue(value: unknown, row: TaskRow | undefined): TaskRow['linkedIssue'] {
  if (value === null || value === undefined) return null;
  const parsed = linkedIssue.safeParse(value);
  return parsed.status === 'ok' ? parsed.data : (row?.linkedIssue ?? null);
}

function sameTask(row: TaskRow, values: MirroredTaskValues): boolean {
  return (Object.keys(values) as (keyof MirroredTaskValues)[]).every((key) =>
    key === 'linkedIssue'
      ? JSON.stringify(row[key]) === JSON.stringify(values[key])
      : row[key] === values[key]
  );
}

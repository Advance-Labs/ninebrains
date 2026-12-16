import { isLocalHostRef, sshConnectionIdOf, type HostRef } from '@emdash/core/primitives/host/api';
import {
  catalogContract,
  catalogSnapshotSchema,
  type CatalogSnapshot,
} from '@emdash/core/runtimes/catalog/api';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { observe, remote, whenReady } from '@emdash/wire/state';
import { eq } from 'drizzle-orm';
import { conversationWireEvents } from '@core/features/conversations/api/node';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { mapConversationRowToConversation } from '@core/features/conversations/api/node/utils';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { projectSubject } from '@core/features/projects/contributions/subject';
import { taskSubject } from '@core/features/tasks/contributions/subject';
import { terminalWireEvents } from '@core/features/terminals/api/node';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import type { Project } from '@core/primitives/projects/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { hostCatalogHiddenProjects, projects, tasks } from '@core/services/app-db/node/schema';
import type { Hosts } from '@core/services/hosts/node/hosts';
import type { CatalogGateway } from '../api/node/catalog-gateway';
import type { HostCatalog, ProjectVisibilityError } from '../api/node/host-catalog';
import { applyCatalogSnapshot, type AppliedCatalogChanges } from './apply-catalog-snapshot';
import {
  addSeenRecords,
  forgetSeenRecords,
  isImportFinished,
  markImportFinished,
  markImportNeeded,
  markImportStarted,
  markViewStateMoved,
  readHiddenProjectIds,
  readHostState,
  readPendingViewStateMoves,
  readSeenRecords,
  resolveProjectId,
} from './catalog-state';
import {
  connectedCatalogMode,
  createHostCatalogGateway,
  type CatalogClient,
} from './host-catalog-gateway';
import { buildImportBatch, hasUnseenRecords } from './import-batch';
import { LocalWrites } from './local-writes';
import { mergeProject } from './merge-project';
import { moveProjectViewState, type ViewStateClient } from './move-view-state';
import { indexProject, removeProjectFromIndex } from './search-mirror';

const IMPORT_WAIT_MS = 10_000;
const IMPORT_RETRY_MS = 30_000;

export type HostCatalogOptions = {
  db: AppDb;
  hosts: Pick<Hosts, 'get'>;
  scope: Scope;
  /**
   * Drops this computer's registration of a task's sessions and leaves the host's running. Called
   * before windows hear that a task or project is gone, because closing a project otherwise stops
   * the agents of every task still registered for it.
   */
  sessions: {
    releaseTask(taskId: string): Promise<unknown>;
    releaseProject(projectId: string): Promise<unknown>;
  };
  getProject(projectId: string): Promise<Project | undefined>;
  getViewStateClient(): Promise<ViewStateClient>;
  onError?: (context: string, error: unknown) => void;
};

type Attachment = {
  host: HostRef;
  connectionId: string;
  scope: Scope;
  catalog: CatalogClient;
  latest: CatalogSnapshot | undefined;
  chain: Promise<void>;
  queued: boolean;
  /** Whether this connection has already offered the host our rows it has not seen. */
  offered: boolean;
  waitingLinks: boolean;
  withoutRepository: Set<string>;
  retry: NodeJS.Timeout | undefined;
};

/**
 * Keeps this computer's projects, tasks, terminals and conversation links equal to the catalog
 * of each shared host. On every connection it first gives the host the rows only this computer
 * has, then applies the host's snapshots as they arrive. Local and older hosts are never touched.
 */
export class HostCatalogService implements HostCatalog {
  readonly gateway: CatalogGateway;
  private readonly attachments = new Map<string, Attachment>();
  private readonly writes = new Map<string, LocalWrites>();
  private readonly importWaiters = new Map<string, Set<() => void>>();
  private disposed = false;

  constructor(private readonly options: HostCatalogOptions) {
    this.gateway = createHostCatalogGateway({
      hosts: options.hosts,
      writesFor: (id) => this.writesFor(id),
      waitForImport: (id) => this.waitForImport(id),
      hasShared: (id) => readHostState(options.db, id) !== undefined,
      onError: options.onError,
    });
    // Links and projects can arrive before the mirror rows they point to.
    options.scope.add(
      appDbPokes.conversations.subscription().subscribe(() => {
        for (const attachment of this.attachments.values()) {
          if (attachment.waitingLinks) this.schedule(attachment);
        }
      })
    );
    options.scope.add(
      appDbPokes.workspaces.subscription().subscribe(() => {
        for (const attachment of this.attachments.values()) {
          if (attachment.withoutRepository.size > 0) this.schedule(attachment);
        }
      })
    );
    options.scope.add(() => this.dispose());
  }

  /** Call once the host's workspace mirror has converged: imported projects name its ids. */
  async attachHost(host: HostRef): Promise<void> {
    const connectionId = sshConnectionIdOf(host);
    if (this.disposed || isLocalHostRef(host) || !connectionId) return;
    this.detachHost(host);
    const mode = connectedCatalogMode(this.options.hosts, host);
    if (mode === 'unsupported') {
      // Anything created while the host had no catalog must reach it once it has one.
      markImportNeeded(this.options.db, connectionId);
      return;
    }
    if (mode !== 'shared') return;
    const service = this.options.hosts.get(host);
    if (!service) return;
    const { client } = await service.runtime.client({ waitForReady: false });
    if (this.disposed || this.attachments.has(connectionId)) return;

    const scope = createScope({ label: `host-catalog:${connectionId}` });
    const attachment: Attachment = {
      host,
      connectionId,
      scope,
      catalog: client.catalog,
      latest: undefined,
      chain: Promise.resolve(),
      queued: false,
      offered: false,
      waitingLinks: false,
      withoutRepository: new Set(),
      retry: undefined,
    };
    scope.add(() => clearTimeout(attachment.retry));
    this.attachments.set(connectionId, attachment);
    const records = remote(catalogContract.records, client.catalog.records, { scope });
    const state = records(undefined).states.snapshot;
    observe(
      state,
      (next) => {
        if (next.status === 'error') {
          this.options.onError?.('host catalog subscription', next.error);
          return;
        }
        if (next.status === 'loading' || !next.value) return;
        const parsed = catalogSnapshotSchema.safeParse(next.value);
        if (!parsed.success) {
          this.options.onError?.('host catalog snapshot was not understood', parsed.error);
          return;
        }
        attachment.latest = parsed.data;
        this.schedule(attachment);
      },
      { scope }
    );
    await whenReady(state, { scope });
    await attachment.chain;
  }

  detachHost(host: HostRef): void {
    const connectionId = sshConnectionIdOf(host);
    const attachment = connectionId ? this.attachments.get(connectionId) : undefined;
    if (!attachment) return;
    this.attachments.delete(attachment.connectionId);
    void attachment.scope.dispose();
  }

  dispose(): void {
    this.disposed = true;
    for (const attachment of this.attachments.values()) void attachment.scope.dispose();
    this.attachments.clear();
    for (const waiters of this.importWaiters.values()) {
      for (const settle of waiters) settle();
    }
    this.importWaiters.clear();
  }

  isHidden(projectId: string): boolean {
    return readHiddenProjectIds(this.options.db).has(projectId);
  }

  listHiddenProjects(host: HostRef): { projectId: string; name: string }[] {
    const connectionId = sshConnectionIdOf(host);
    if (!connectionId) return [];
    return this.options.db
      .select({ projectId: projects.id, name: projects.name })
      .from(hostCatalogHiddenProjects)
      .innerJoin(projects, eq(projects.id, hostCatalogHiddenProjects.projectId))
      .where(eq(hostCatalogHiddenProjects.sshConnectionId, connectionId))
      .all();
  }

  currentProjectId(projectId: string): string {
    return resolveProjectId(this.options.db, projectId);
  }

  async hideProject(projectId: string): Promise<Result<void, ProjectVisibilityError>> {
    const { db } = this.options;
    const now = Date.now();
    const result = db.transaction((tx): Result<boolean, ProjectVisibilityError> => {
      const row = tx
        .select({
          deletedAt: projects.deletedAt,
          location: workspaces.location,
          connectionId: workspaces.sshConnectionId,
        })
        .from(projects)
        .leftJoin(workspaces, eq(workspaces.id, projects.repositoryWorkspaceId))
        .where(eq(projects.id, projectId))
        .get();
      if (readHiddenProjectIds(tx).has(projectId)) return ok(false);
      if (!row || row.deletedAt !== null) return err({ type: 'project-not-found', projectId });
      if (row.location !== 'remote' || !row.connectionId) {
        return err({ type: 'not-remote', projectId });
      }
      tx.insert(hostCatalogHiddenProjects)
        .values({ projectId, sshConnectionId: row.connectionId, hiddenAt: now })
        .run();
      tx.update(projects)
        .set({ deletedAt: new Date(now).toISOString() })
        .where(eq(projects.id, projectId))
        .run();
      removeProjectFromIndex(tx, projectId);
      return ok(true);
    });
    if (!result.success) return result;
    if (result.data) {
      await this.attempt('release a hidden project', () =>
        this.options.sessions.releaseProject(projectId)
      );
      projectEvents._emit('project:deleted', projectId);
      appDbPokes.projects.poke({ projectId });
    }
    return ok(undefined);
  }

  async unhideProject(projectId: string): Promise<Result<void, ProjectVisibilityError>> {
    const { db } = this.options;
    const shown = db.transaction((tx) => {
      const row = tx.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!row) return 'missing' as const;
      const hidden = tx
        .delete(hostCatalogHiddenProjects)
        .where(eq(hostCatalogHiddenProjects.projectId, projectId))
        .run().changes;
      if (hidden === 0) return row.deletedAt === null ? ('visible' as const) : ('missing' as const);
      tx.update(projects).set({ deletedAt: null }).where(eq(projects.id, projectId)).run();
      indexProject(tx, projectId);
      return 'shown' as const;
    });
    if (shown === 'missing') return err({ type: 'project-not-found', projectId });
    if (shown === 'shown') {
      await this.announceProject(projectId);
      appDbPokes.projects.poke({ projectId });
      appDbPokes.tasks.poke({ projectId });
    }
    return ok(undefined);
  }

  private writesFor(connectionId: string): LocalWrites {
    let writes = this.writes.get(connectionId);
    if (!writes) {
      writes = new LocalWrites(this.options.scope, () => {
        const attachment = this.attachments.get(connectionId);
        if (attachment) this.schedule(attachment);
      });
      this.writes.set(connectionId, writes);
    }
    return writes;
  }

  /** A change to a record the host has not been given yet would be refused as unknown. */
  private waitForImport(connectionId: string): Promise<void> {
    if (this.disposed || readHostState(this.options.db, connectionId)?.importedAt) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiters = this.importWaiters.get(connectionId) ?? new Set();
      this.importWaiters.set(connectionId, waiters);
      const settle = () => {
        clearTimeout(timer);
        waiters.delete(settle);
        resolve();
      };
      const timer = setTimeout(settle, IMPORT_WAIT_MS);
      waiters.add(settle);
    });
  }

  /** One run at a time per host; requests made during a run share the next one. */
  private schedule(attachment: Attachment): void {
    if (attachment.queued || attachment.scope.disposed) return;
    attachment.queued = true;
    attachment.chain = attachment.chain
      .then(() => {
        attachment.queued = false;
        return this.converge(attachment);
      })
      .catch((error) => this.options.onError?.('host catalog sync', error));
  }

  private async converge(attachment: Attachment): Promise<void> {
    const { db } = this.options;
    const { connectionId } = attachment;
    const snapshot = attachment.latest;
    if (!snapshot || attachment.scope.disposed) return;

    const merged: AppliedCatalogChanges['mergedProjects'] = [];
    if (!isImportFinished(db, connectionId, snapshot.hostId) || !attachment.offered) {
      const imported = await this.importLocalRows(attachment, snapshot);
      if (attachment.scope.disposed) return;
      if (imported) merged.push(...imported);
      else this.retryLater(attachment);
    }
    const current = attachment.latest ?? snapshot;
    // Not imported, or the host was replaced during the import: applying now could remove rows
    // that exist only here.
    if (!isImportFinished(db, connectionId, current.hostId)) {
      await this.publish(attachment, null, merged);
      return;
    }
    const writes = this.writesFor(connectionId);
    const changes = applyCatalogSnapshot({
      db,
      connectionId,
      snapshot: current,
      isHeld: (kind, id, reason) => writes.isHeld(kind, id, reason),
    });
    attachment.waitingLinks = changes.hasWaitingLinks;
    await this.publish(attachment, changes, [...merged, ...changes.mergedProjects]);
  }

  private retryLater(attachment: Attachment): void {
    clearTimeout(attachment.retry);
    attachment.retry = setTimeout(() => this.schedule(attachment), IMPORT_RETRY_MS);
    attachment.retry.unref();
  }

  /** Returns the project ids the host replaced, or null when the host did not take the rows. */
  private async importLocalRows(
    attachment: Attachment,
    { hostId }: CatalogSnapshot
  ): Promise<{ from: string; to: string }[] | null> {
    const { db } = this.options;
    const { connectionId } = attachment;
    if (readHostState(db, connectionId)?.hostId !== hostId) {
      db.transaction((tx) => {
        forgetSeenRecords(tx, connectionId);
        // Before the request: the host may keep the rows even if its answer never arrives, and
        // from then on an offline change here would lose against the host's copy.
        markImportStarted(tx, connectionId, hostId);
      });
    }
    const batch = buildImportBatch(db, connectionId);
    const finished = isImportFinished(db, connectionId, hostId);
    if (finished && !hasUnseenRecords(batch, readSeenRecords(db, connectionId))) {
      attachment.offered = true;
      return [];
    }
    let result: Awaited<ReturnType<CatalogClient['importBatch']>>;
    try {
      result = await attachment.catalog.importBatch(batch);
    } catch (error) {
      this.options.onError?.('host catalog import', error);
      return null;
    }
    if (!result.success) {
      this.options.onError?.('host catalog import', result.error);
      return null;
    }
    const { projectIds, skippedDeleted } = result.data;
    const merged = Object.entries(projectIds).flatMap(([from, to]) =>
      from === to ? [] : [{ from, to }]
    );
    const now = Date.now();
    db.transaction((tx) => {
      for (const { from, to } of merged) mergeProject(db, tx, from, to, now);
      // Deleted on the host while we were away: known there, so the next apply removes them.
      addSeenRecords(tx, connectionId, skippedDeleted);
      markImportFinished(tx, connectionId, hostId, now);
    });
    attachment.offered = true;
    for (const settle of [...(this.importWaiters.get(connectionId) ?? [])]) settle();
    return merged;
  }

  /** Everything after the commit: moved view state, released sessions, events, then pokes. */
  private async publish(
    attachment: Attachment,
    changes: AppliedCatalogChanges | null,
    merged: readonly { from: string; to: string }[]
  ): Promise<void> {
    await this.moveViewState();
    for (const { from } of merged) {
      await this.attempt('release a merged project', () =>
        this.options.sessions.releaseProject(from)
      );
    }
    for (const { from, to } of merged) {
      projectEvents._emit('project:deleted', from);
      await this.announceProject(to);
    }
    if (changes) await this.publishChanges(attachment, changes);
    if (merged.length > 0) {
      appDbPokes.tasks.poke({});
      appDbPokes.conversations.poke({});
      appDbPokes.projects.poke({});
    }
  }

  private async publishChanges(
    attachment: Attachment,
    changes: AppliedCatalogChanges
  ): Promise<void> {
    const { sessions } = this.options;
    for (const { id } of changes.removedTasks) {
      await this.attempt('release a removed task', () => sessions.releaseTask(id));
    }
    for (const id of changes.removedProjects) {
      await this.attempt('release a removed project', () => sessions.releaseProject(id));
    }
    await this.forgetViewState(changes);

    const withoutRepository = new Set(changes.projectsWithoutRepository);
    const arrived = [...attachment.withoutRepository].filter((id) => !withoutRepository.has(id));
    attachment.withoutRepository = withoutRepository;
    for (const id of new Set([...changes.createdProjects, ...arrived])) {
      await this.announceProject(id);
    }
    for (const { id, name } of changes.renamedProjects) {
      projectEvents._emit('project:renamed', id, name);
    }
    for (const id of changes.removedProjects) projectEvents._emit('project:deleted', id);
    this.publishConversations(changes);
    const tasksWithTerminals = new Map(
      changes.changedTerminals.map((task) => [task.taskId, task] as const)
    );
    for (const task of tasksWithTerminals.values()) terminalWireEvents.emit(undefined, task);

    const tasksChanged = changes.changedTasks.length > 0 || changes.removedTasks.length > 0;
    if (tasksChanged) {
      const ids = [...changes.changedTasks, ...changes.removedTasks].map((task) => task.projectId);
      for (const projectId of new Set(ids)) appDbPokes.tasks.poke({ projectId });
    }
    if (changes.linkedConversations.length > 0 || changes.unlinkedConversations.length > 0) {
      appDbPokes.conversations.poke({});
    }
    if (
      changes.createdProjects.length > 0 ||
      changes.renamedProjects.length > 0 ||
      changes.removedProjects.length > 0 ||
      arrived.length > 0
    ) {
      appDbPokes.projects.poke({});
    }
  }

  private publishConversations(changes: AppliedCatalogChanges): void {
    const registry = createConversationRegistry(this.options.db);
    for (const id of changes.linkedConversations) {
      const row = registry.getLive(id);
      const conversation = row ? mapConversationRowToConversation(row) : null;
      if (!conversation) continue;
      conversationEvents._emit('conversation:created', conversation);
      conversationWireEvents.emit(undefined, { type: 'created', conversation });
    }
    for (const id of changes.unlinkedConversations) {
      conversationEvents._emit('conversation:deleted', id);
      conversationWireEvents.emit(undefined, { type: 'removed', conversationId: id });
    }
  }

  private async announceProject(projectId: string): Promise<void> {
    const project = await this.options.getProject(projectId);
    if (project) projectEvents._emit('project:created', project);
  }

  /** Also finishes moves an earlier run did not complete. */
  private async moveViewState(): Promise<void> {
    const { db } = this.options;
    const pending = readPendingViewStateMoves(db);
    if (pending.length === 0) return;
    await this.attempt('move view state of a merged project', async () => {
      const client = await this.options.getViewStateClient();
      for (const { oldProjectId, newProjectId } of pending) {
        const taskIds = db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.projectId, newProjectId))
          .all()
          .map((row) => row.id);
        await moveProjectViewState({
          client,
          fromProjectId: oldProjectId,
          toProjectId: newProjectId,
          taskIds,
        });
        markViewStateMoved(db, [oldProjectId], Date.now());
      }
    });
  }

  private async forgetViewState(changes: AppliedCatalogChanges): Promise<void> {
    const subjects = [
      ...changes.removedTasks.map(({ id }) => taskSubject({ taskId: id })),
      ...changes.removedProjects.map((id) => projectSubject({ projectId: id })),
    ];
    if (subjects.length === 0) return;
    await this.attempt('forget view state of removed records', async () => {
      const client = await this.options.getViewStateClient();
      for (const subject of subjects) {
        const result = await client.deleteBySubject(subject);
        if (!result.success) throw new Error(result.error.message);
      }
    });
  }

  private async attempt(context: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.options.onError?.(`host catalog: could not ${context}`, error);
    }
  }
}

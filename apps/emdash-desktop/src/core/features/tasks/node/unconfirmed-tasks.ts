import { randomUUID } from 'node:crypto';
import type { CatalogTask, CreateTaskInput } from '@emdash/core/runtimes/catalog/api';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  conversationRegistryTable as conversations,
  createConversationRegistry,
} from '@core/features/conversations/api/node/registry';
import type { SharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { kv, tasks, terminals } from '@core/services/app-db/node/schema';
import type { TaskDeletionResult } from './operations/deleteTask';
import {
  PendingCatalogWork,
  writePendingWork,
  type PendingWorkOutcome,
} from './pending-catalog-work';

const KEY_PREFIX = 'shared-catalog:unconfirmed-task:';

/** Tells a creation that is still running here from one that an earlier launch left behind. */
const THIS_LAUNCH = randomUUID();

const unconfirmedTaskSchema = z.object({
  projectId: z.string(),
  workspaceId: z.string().nullable(),
  conversationId: z.string().nullable(),
  /** The launch that is still waiting for the host's answer; null once it gave up. */
  creatingIn: z.string().nullable(),
});
type UnconfirmedTask = z.infer<typeof unconfirmedTaskSchema>;

const keyFor = (taskId: string) => `${KEY_PREFIX}${taskId}`;

/** Call before asking the host to create the task, and one of the two below once it is settled. */
export function rememberUnconfirmedTask(
  db: Pick<DrizzleTx, 'insert'>,
  input: CreateTaskInput
): void {
  const value: UnconfirmedTask = {
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    conversationId: input.conversationLinks[0]?.conversationId ?? null,
    creatingIn: THIS_LAUNCH,
  };
  writePendingWork(db, keyFor(input.id), JSON.stringify(value));
}

/** The task has its row here, or is certainly not on the host. */
export function forgetUnconfirmedTask(db: Pick<DrizzleTx, 'delete'>, taskId: string): void {
  db.delete(kv)
    .where(eq(kv.key, keyFor(taskId)))
    .run();
}

/** The creation failed here, but the host may have the task. */
export function leaveUnconfirmedTask(db: Pick<AppDb, 'select' | 'insert'>, taskId: string): void {
  const row = db
    .select()
    .from(kv)
    .where(eq(kv.key, keyFor(taskId)))
    .get();
  const task = row && parse(row.value);
  if (task) {
    writePendingWork(db, keyFor(taskId), JSON.stringify({ ...task, creatingIn: null }));
  }
}

/**
 * Takes back tasks whose creation was reported as failed, but which the host did create because
 * only its answer was lost. Everyone would see such a task, and trying again makes a second one.
 * A task that somebody has used since then is no longer ours to take back.
 */
export class UnconfirmedTasks {
  private readonly work: PendingCatalogWork;

  constructor(
    private readonly dependencies: {
      db: AppDb;
      catalogs: Pick<SharedCatalogResolver, 'forProject'>;
      deleteTask(input: {
        taskId: string;
        deleteWorktree: false;
        deleteConversations: true;
      }): Promise<TaskDeletionResult>;
    }
  ) {
    this.work = new PendingCatalogWork({
      db: dependencies.db,
      keyPrefix: KEY_PREFIX,
      handle: (taskId, value) => this.settle(taskId, value),
    });
  }

  /** The host's catalog and conversations arrive as changes to our rows, so follow those. */
  start(): () => void {
    return this.work.start([
      (run) => appDbPokes.tasks.subscription().subscribe(run),
      (run) => appDbPokes.conversations.subscription().subscribe(run),
    ]);
  }

  run(): Promise<void> {
    return this.work.run();
  }

  private async settle(taskId: string, value: string): Promise<PendingWorkOutcome> {
    const { catalogs } = this.dependencies;
    const created = parse(value);
    if (!created) return 'done';
    if (created.creatingIn === THIS_LAUNCH) return 'wait';

    const catalog = await catalogs.forProject(created.projectId);
    // Offline, or connected to a server that cannot say. The task stays where it is either way.
    if (!catalog.success || !catalog.data) return 'wait';
    const record = await catalog.data.readTask(taskId);
    if (!record.success) return record.error.type === 'shared-host-deleted' ? 'done' : 'retry';

    const use = this.findUse(taskId, created, record.data);
    if (use === 'unknown') return 'wait';
    if (use === 'used') return 'done';
    const deleted = await this.dependencies.deleteTask({
      taskId,
      deleteWorktree: false,
      deleteConversations: true,
    });
    return deleted.success ? 'done' : 'retry';
  }

  /**
   * `unknown` until the host's rows have arrived here: until then, a terminal or a conversation
   * that another computer added would be invisible to us.
   */
  private findUse(
    taskId: string,
    created: UnconfirmedTask,
    record: CatalogTask
  ): 'used' | 'unused' | 'unknown' {
    // The host counts every change to the task itself.
    if (record.revision !== 1 || record.workspaceId !== created.workspaceId) return 'used';

    const { db } = this.dependencies;
    const row = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return 'unknown';
    if (row.lastInteractedAt !== null || row.workspaceId !== created.workspaceId) return 'used';
    const terminal = db.select().from(terminals).where(eq(terminals.taskId, taskId)).get();
    if (terminal) return 'used';

    const linked = db.select().from(conversations).where(eq(conversations.taskId, taskId)).all();
    if (linked.some((conversation) => conversation.id !== created.conversationId)) return 'used';
    if (!created.conversationId) return 'unused';
    const initial = createConversationRegistry(db).getLive(created.conversationId);
    if (!initial || initial.taskId === null) return 'unknown';
    const started =
      initial.taskId !== taskId ||
      initial.lastSessionActivityAt !== null ||
      initial.providerSessionId !== null;
    return started ? 'used' : 'unused';
  }
}

function parse(value: string): UnconfirmedTask | null {
  try {
    return unconfirmedTaskSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

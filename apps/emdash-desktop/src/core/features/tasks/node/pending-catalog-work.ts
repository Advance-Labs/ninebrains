import { log } from '@emdash/shared/logger';
import { eq, like } from 'drizzle-orm';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { kv } from '@core/services/app-db/node/schema';

/** How long a failure that nothing will announce the end of waits for its next try. */
export const RETRY_DELAY_MS = 60_000;

/**
 * - `done`: forget it.
 * - `wait`: keep it. A change the caller listens to will run it again.
 * - `retry`: keep it, and also try again after a while.
 */
export type PendingWorkOutcome = 'done' | 'wait' | 'retry';

/**
 * Changes to a shared host's catalog that are still owed for a task. Each is a row in `kv`, written
 * in the transaction that makes it necessary, so it survives an app that quits before it is done.
 */
export class PendingCatalogWork {
  private running: Promise<void> | null = null;
  private again = false;
  private started = false;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly options: {
      db: AppDb;
      keyPrefix: string;
      handle(taskId: string, value: string): Promise<PendingWorkOutcome>;
    }
  ) {}

  /** Runs what an earlier launch left behind, then whatever each trigger asks for. */
  start(triggers: readonly ((run: () => void) => () => void)[]): () => void {
    this.started = true;
    const unsubscribe = triggers.map((subscribe) => subscribe(() => void this.run()));
    void this.run();
    return () => {
      this.started = false;
      clearTimeout(this.retry);
      for (const stop of unsubscribe) stop();
    };
  }

  /** Settles once everything pending at the time of this call was looked at. */
  run(): Promise<void> {
    this.again = true;
    this.running ??= this.drain();
    return this.running;
  }

  private async drain(): Promise<void> {
    // `running` is assigned after the first pause, so clearing it below always comes later.
    await Promise.resolve();
    try {
      while (this.again) {
        this.again = false;
        await this.runAll();
      }
    } catch (error) {
      log.warn('PendingCatalogWork: could not read pending work', { error });
    } finally {
      // Same step as the last look at `again`, so no request falls in between.
      this.running = null;
    }
  }

  private async runAll(): Promise<void> {
    const { db, keyPrefix, handle } = this.options;
    const pending = db
      .select()
      .from(kv)
      .where(like(kv.key, `${keyPrefix}%`))
      .all();
    let retry = false;
    for (const { key, value } of pending) {
      const outcome = await handle(key.slice(keyPrefix.length), value).catch((error: unknown) => {
        log.warn('PendingCatalogWork: failed', { key, error });
        return 'retry' as const;
      });
      if (outcome === 'done') db.delete(kv).where(eq(kv.key, key)).run();
      if (outcome === 'retry') retry = true;
    }
    clearTimeout(this.retry);
    if (!retry || !this.started) return;
    this.retry = setTimeout(() => void this.run(), RETRY_DELAY_MS);
    this.retry.unref?.();
  }
}

export function writePendingWork(tx: Pick<DrizzleTx, 'insert'>, key: string, value = '1'): void {
  const updatedAt = Date.now();
  tx.insert(kv)
    .values({ key, value, updatedAt })
    .onConflictDoUpdate({ target: kv.key, set: { value, updatedAt } })
    .run();
}

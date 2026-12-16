import type { CatalogKind } from '@emdash/core/runtimes/catalog/api';
import type { Scope } from '@emdash/shared/concurrency';

/** Long enough for the local insert that follows a catalog create. */
export const CREATE_HOLD_MS = 10_000;
/** Deleting stops sessions and removes a worktree before the local row goes. */
export const REMOVE_HOLD_MS = 60_000;

/** A local create still inserts its row after the host accepts; a local remove still cleans up. */
export type HoldReason = 'create' | 'remove';

export type Hold = {
  /** The host accepted: keep the record held while the caller writes its own row. */
  expireAfter(ms: number): void;
  release(): void;
};

/**
 * Records a local operation has changed on the host but not yet in this computer's database. The
 * host's snapshot can arrive in between; applying it then would insert a row the caller is about
 * to insert, or remove one it is still cleaning up. Held records are left alone until the hold
 * ends, and `onRelease` then applies the snapshot again in case the caller never finished. A create
 * does not hold back another computer's deletion once its row is here.
 */
export class LocalWrites {
  private readonly holds = new Map<string, number>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    scope: Scope,
    private readonly onRelease: () => void
  ) {
    scope.add(() => {
      for (const timer of this.timers) clearTimeout(timer);
    });
  }

  isHeld(kind: CatalogKind, id: string, reason: HoldReason): boolean {
    return this.holds.has(holdKey(kind, id, reason));
  }

  hold(kind: CatalogKind, id: string, reason: HoldReason): Hold {
    const key = holdKey(kind, id, reason);
    this.holds.set(key, (this.holds.get(key) ?? 0) + 1);
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      const count = (this.holds.get(key) ?? 1) - 1;
      if (count > 0) this.holds.set(key, count);
      else this.holds.delete(key);
      this.onRelease();
    };
    return {
      release,
      expireAfter: (ms) => {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          release();
        }, ms);
        timer.unref();
        this.timers.add(timer);
      },
    };
  }
}

function holdKey(kind: CatalogKind, id: string, reason: HoldReason): string {
  return `${reason}:${kind}:${id}`;
}

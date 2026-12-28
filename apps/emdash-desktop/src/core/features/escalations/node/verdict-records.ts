/**
 * What this desktop already did with a phone's verdict, one `kv` row per escalation. It survives a
 * restart, so a host cannot replay an old answer. Unlike `AppDbKeyValueStore`, a row that cannot be
 * read throws: the bridge then does nothing, instead of taking it for "never acted".
 */
import { and, eq, like, lt } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDb } from '@core/services/app-db/node/db';
import { kv } from '@core/services/app-db/node/schema';

const PREFIX = 'factory-verdict:';
/** Far past any escalation's life; an id nobody published is never acted on anyway. */
export const VERDICT_RECORD_TTL_MS = 7 * 24 * 3_600_000;

const verdictRecordSchema = z.object({
  /** The latest one published. */
  revision: z.number().int(),
  /** Every nonce acted on. `null`: claimed, and the outcome is not known (yet). */
  acted: z.array(z.object({ nonce: z.string(), outcome: z.enum(['applied', 'stale']).nullable() })),
});
export type VerdictRecord = z.infer<typeof verdictRecordSchema>;

export interface VerdictRecords {
  get(escalationId: string): Promise<VerdictRecord | null>;
  put(escalationId: string, record: VerdictRecord): Promise<void>;
}

export function createVerdictRecords(db: AppDb): VerdictRecords & { prune(): Promise<void> } {
  return {
    async get(id) {
      const [row] = await db
        .select({ value: kv.value })
        .from(kv)
        .where(eq(kv.key, PREFIX + id));
      return row ? verdictRecordSchema.parse(JSON.parse(row.value)) : null;
    },
    async put(id, record) {
      const set = { value: JSON.stringify(record), updatedAt: Date.now() };
      await db
        .insert(kv)
        .values({ key: PREFIX + id, ...set })
        .onConflictDoUpdate({ target: kv.key, set });
    },
    async prune() {
      const before = Date.now() - VERDICT_RECORD_TTL_MS;
      await db.delete(kv).where(and(like(kv.key, `${PREFIX}%`), lt(kv.updatedAt, before)));
    },
  };
}

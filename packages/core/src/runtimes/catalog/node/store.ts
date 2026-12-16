import { randomUUID } from 'node:crypto';
import {
  applyCatalogChange,
  emptyCatalogData,
  type CatalogChange,
  type CatalogData,
} from '#runtimes/catalog/api';

/** Durable storage behind the catalog runtime, which is its only caller. */
export interface CatalogStore {
  /** Everything stored, with a `hostId` created on first use. */
  load(): CatalogData;
  /** Writes the whole change in one transaction, or throws and writes nothing. */
  commit(change: CatalogChange): void;
  close(): void;
}

/** Loses its data, and so its `hostId`, with the process. */
export function createInMemoryCatalogStore(
  data: CatalogData = emptyCatalogData(randomUUID())
): CatalogStore {
  let current = data;
  return {
    load: () => current,
    commit(change) {
      current = applyCatalogChange(current, change);
    },
    close() {},
  };
}

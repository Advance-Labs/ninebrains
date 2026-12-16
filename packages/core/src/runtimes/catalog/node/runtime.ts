import { err, ok, type Result } from '@emdash/shared';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { type LeasedLiveModelProvider } from '@emdash/wire/rpc';
import { cell, expose, type Cell } from '@emdash/wire/state';
import {
  applyCatalogChange,
  catalogContract,
  createCatalogProject,
  createCatalogTask,
  createCatalogTerminal,
  importIntoCatalog,
  linkCatalogConversation,
  removeFromCatalog,
  updateCatalogProject,
  updateCatalogTask,
  updateCatalogTerminal,
  type CatalogConversationLink,
  type CatalogData,
  type CatalogError,
  type CatalogOperationResult,
  type CatalogProject,
  type CatalogSnapshot,
  type CatalogTask,
  type CatalogTerminal,
  type CreateProjectInput,
  type CreateTaskInput,
  type CreateTerminalInput,
  type ImportBatchInput,
  type ImportBatchResult,
  type RemoveInput,
  type UpdateProjectInput,
  type UpdateTaskInput,
  type UpdateTerminalInput,
} from '#runtimes/catalog/api';
import type { CatalogStore } from './store';

export type CatalogRuntimeOptions = {
  store: CatalogStore;
  clock?: Clock;
  logger?: Logger;
};

type Operation<Input, T> = (
  data: CatalogData,
  input: Input,
  now: number
) => CatalogOperationResult<T>;

/** The sole writer of the catalog. Each mutation commits to the store before it publishes. */
export class CatalogRuntime {
  private readonly store: CatalogStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly snapshotCell: Cell<CatalogSnapshot>;
  private data: CatalogData;
  readonly recordsHost: LeasedLiveModelProvider<typeof catalogContract.records>;

  constructor(options: CatalogRuntimeOptions) {
    this.store = options.store;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.data = this.store.load();
    this.snapshotCell = cell<CatalogSnapshot>(this.data.snapshot, { name: 'catalog-snapshot' });
    this.recordsHost = expose(
      catalogContract.records,
      { snapshot: () => this.snapshotCell },
      { publish: { snapshot: 'diff' } }
    );
  }

  dispose(): void {
    void this.recordsHost.dispose();
  }

  importBatch(input: ImportBatchInput): Result<ImportBatchResult, CatalogError> {
    return this.run(importIntoCatalog, input);
  }

  createProject(input: CreateProjectInput): Result<CatalogProject, CatalogError> {
    return this.run(createCatalogProject, input);
  }

  updateProject(input: UpdateProjectInput): Result<CatalogProject, CatalogError> {
    return this.run(updateCatalogProject, input);
  }

  createTask(input: CreateTaskInput): Result<CatalogTask, CatalogError> {
    return this.run(createCatalogTask, input);
  }

  updateTask(input: UpdateTaskInput): Result<CatalogTask, CatalogError> {
    return this.run(updateCatalogTask, input);
  }

  createTerminal(input: CreateTerminalInput): Result<CatalogTerminal, CatalogError> {
    return this.run(createCatalogTerminal, input);
  }

  updateTerminal(input: UpdateTerminalInput): Result<CatalogTerminal, CatalogError> {
    return this.run(updateCatalogTerminal, input);
  }

  linkConversation(input: CatalogConversationLink): Result<CatalogConversationLink, CatalogError> {
    return this.run(linkCatalogConversation, input);
  }

  remove(input: RemoveInput): Result<void, CatalogError> {
    return this.run(removeFromCatalog, input);
  }

  private run<Input, T>(operation: Operation<Input, T>, input: Input): Result<T, CatalogError> {
    const result = operation(this.data, input, this.clock.now());
    if (!result.success) return result;
    const { value, change } = result.data;
    if (change) {
      try {
        this.store.commit(change);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn('catalog: could not save a change', { error: message });
        return err({ type: 'io', message });
      }
      this.data = applyCatalogChange(this.data, change);
      this.snapshotCell.set(this.data.snapshot);
    }
    return ok(value);
  }
}

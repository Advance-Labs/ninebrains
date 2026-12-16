import { randomUUID } from 'node:crypto';
import { hostRef } from '@emdash/core/primitives/host/api';
import {
  applyCatalogChange,
  catalogContract,
  createCatalogProject,
  createCatalogTask,
  createCatalogTerminal,
  emptyCatalogData,
  importIntoCatalog,
  linkCatalogConversation,
  removeFromCatalog,
  updateCatalogProject,
  updateCatalogTask,
  updateCatalogTerminal,
  type CatalogData,
  type CatalogError,
  type CatalogOperationResult,
  type CatalogSnapshot,
  type CreateProjectInput,
  type CreateTaskInput,
} from '@emdash/core/runtimes/catalog/api';
import { ok, type Result } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { createController, type Controller } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { openFixture } from '@tooling/utils/db';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import type { MementoModelKey, MementoRow } from '@core/primitives/mementos/api';
import type { Hosts } from '@core/services/hosts/node/hosts';
import { HostCatalogService } from '../host-catalog-service';
import type { ViewStateClient } from '../move-view-state';

export const CONNECTION_ID = 'ssh-1';
export const HOST = hostRef('remote', CONNECTION_ID);
export const CREATED_AT = Date.parse('2026-01-01T00:00:00.000Z');

export function catalogProject(id: string, repositoryWorkspaceId = `ws-${id}`): CreateProjectInput {
  return { id, repositoryWorkspaceId, name: `Project ${id}`, createdAt: CREATED_AT };
}

export function catalogTask(
  id: string,
  projectId: string,
  over: Partial<CreateTaskInput> = {}
): CreateTaskInput {
  return {
    id,
    projectId,
    name: `Task ${id}`,
    status: 'in_progress',
    statusChangedAt: CREATED_AT,
    isPinned: false,
    archivedAt: null,
    linkedIssue: null,
    workspaceId: null,
    type: 'task',
    automationRunId: null,
    createdAt: CREATED_AT,
    conversationLinks: [],
    ...over,
  };
}

/** The host's own rules from the contract, published the way its runtime publishes them. */
function createFakeCatalogHost() {
  let data = emptyCatalogData(randomUUID());
  const snapshot = cell(data.snapshot);
  const records = expose(
    catalogContract.records,
    { snapshot: () => snapshot },
    { publish: { snapshot: 'diff' } }
  );
  const bind =
    <I, T>(operation: (data: CatalogData, input: I, now: number) => CatalogOperationResult<T>) =>
    (input: I): Result<T, CatalogError> => {
      const result = operation(data, input, Date.now());
      if (!result.success) return result;
      if (result.data.change) {
        data = applyCatalogChange(data, result.data.change);
        snapshot.set(data.snapshot);
      }
      return ok(result.data.value);
    };
  const host = {
    importBatch: bind(importIntoCatalog),
    createProject: bind(createCatalogProject),
    updateProject: bind(updateCatalogProject),
    createTask: bind(createCatalogTask),
    updateTask: bind(updateCatalogTask),
    createTerminal: bind(createCatalogTerminal),
    updateTerminal: bind(updateCatalogTerminal),
    linkConversation: bind(linkCatalogConversation),
    remove: bind(removeFromCatalog),
    /** Loses a project and everything in it without a tombstone, as an older backup does. */
    forget(projectId: string): void {
      const result = removeFromCatalog(data, { kind: 'project', id: projectId }, 0);
      const change = result.success && result.data.change;
      if (change) data = applyCatalogChange(data, { ...change, tombstones: [] });
      snapshot.set(data.snapshot);
    },
  };
  return Object.assign(host, {
    controller: createController(catalogContract, {
      ...host,
      records,
      // Looked up on each call, so a test can replace it.
      importBatch: (input) => host.importBatch(input),
    }),
  });
}

type FakeCatalogHost = ReturnType<typeof createFakeCatalogHost>;

type Row = Record<string, unknown>;
type MementoEntry = { key: MementoModelKey; row: MementoRow };

/**
 * One desktop with a real database, connected to a catalog host over a test wire. `external` is a
 * host that other desktops share; without it the desktop gets a fake one of its own.
 */
export async function createCatalogHarness(external?: Controller) {
  const fixture = await openFixture('empty');
  const { db, sqlite } = fixture;
  sqlite.pragma('foreign_keys = ON');
  const scope = createScope({ label: 'host-catalog-test' });
  const calls: string[] = [];
  const errors: string[] = [];
  const mementos: MementoEntry[] = [];
  const host = { agreedMinor: 1 as number | undefined, viewStateFails: false };
  let runtime: FakeCatalogHost;
  let wire: TestWire<typeof catalogContract>;

  const run = (statement: string, ...values: unknown[]) => {
    sqlite.prepare(statement).run(...values);
  };
  const row = (table: string, id: string) =>
    sqlite.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Row | undefined;

  function startHost(controller?: Controller): void {
    runtime = createFakeCatalogHost();
    wire = createTestWire(catalogContract, controller ?? runtime.controller);
  }
  startHost(external);
  run(
    `INSERT INTO ssh_connections (id, name, host, username) VALUES (?, 'h', 'h', 'u')`,
    CONNECTION_ID
  );

  const createService = () =>
    new HostCatalogService({
      db,
      scope,
      hosts: {
        get: () => ({
          runtime: {
            agreedMinor: () => host.agreedMinor,
            client: async () => ({ client: { catalog: wire.client } }),
          },
        }),
      } as unknown as Pick<Hosts, 'get'>,
      sessions: {
        releaseTask: async (id) => calls.push(`release-task:${id}`),
        releaseProject: async (id) => calls.push(`release-project:${id}`),
      },
      getProject: async () => undefined,
      getViewStateClient: async () => {
        if (host.viewStateFails) throw new Error('worker down');
        return fakeViewStateClient(mementos);
      },
      onError: (context, error) => errors.push(`${context}: ${String(error)}`),
    });
  let service = createService();

  return {
    db,
    sqlite,
    get service(): HostCatalogService {
      return service;
    },
    /** What is left after the app stopped without finishing, and started again. */
    restartApp(): void {
      service.dispose();
      service = createService();
    },
    calls,
    errors,
    mementos,
    host,
    run,
    row,
    get runtime(): FakeCatalogHost {
      return runtime;
    },
    async snapshot(): Promise<CatalogSnapshot> {
      return (await wire.client.records.state(undefined, 'snapshot').snapshot()).data;
    },
    ids: (table: string) =>
      (sqlite.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map(
        ({ id }) => id
      ),
    /** The host lost its state: a new catalog with a new id. */
    async replaceHost(): Promise<void> {
      service.detachHost(HOST);
      await wire.dispose();
      startHost();
    },
    /** The host process went away; `controller` serves from now on. */
    async moveToHost(controller: Controller): Promise<void> {
      service.detachHost(HOST);
      await wire.dispose();
      startHost(controller);
    },
    async dispose(): Promise<void> {
      await scope.dispose();
      await wire.dispose();
      fixture.close();
    },
    addWorkspace(id: string, connectionId: string | null = CONNECTION_ID): void {
      run(
        `INSERT INTO workspaces (id, type, kind, location, ssh_connection_id, path)
         VALUES (?, 'local', 'repository', ?, ?, ?)`,
        id,
        connectionId ? 'remote' : 'local',
        connectionId,
        `/repos/${id}`
      );
    },
    addProject(
      id: string,
      workspaceId = `ws-${id}`,
      connectionId: string | null = CONNECTION_ID
    ): void {
      if (!row('workspaces', workspaceId)) this.addWorkspace(workspaceId, connectionId);
      run(
        `INSERT INTO projects (id, name, repository_workspace_id, base_ref)
         VALUES (?, ?, ?, 'main')`,
        id,
        `Project ${id}`,
        workspaceId
      );
    },
    addTask(id: string, projectId: string): void {
      run(
        `INSERT INTO tasks (id, project_id, name, status) VALUES (?, ?, ?, 'in_progress')`,
        id,
        projectId,
        `Task ${id}`
      );
    },
    addTerminal(id: string, taskId: string, projectId: string): void {
      run(
        `INSERT INTO terminals (id, project_id, task_id, name) VALUES (?, ?, ?, 'sh')`,
        id,
        projectId,
        taskId
      );
    },
    /** What the conversation sync writes, plus a link when the task is known here. */
    addConversation(id: string, taskId?: string, projectId?: string): void {
      const registry = createConversationRegistry(db);
      registry.adopt({
        id,
        title: id,
        provider: 'claude',
        type: 'pty',
        location: 'remote',
        sshConnectionId: CONNECTION_ID,
        observedStatus: 'present',
        lastObservedAt: '2026-01-01T00:00:00.000Z',
      });
      if (taskId && projectId) registry.annotate(id, { taskId, projectId });
    },
    /** Every `table.column` that stores a project id, from the migrated schema. */
    projectIdColumns(): string[] {
      const rows = sqlite
        .prepare(
          `SELECT m.name || '.' || c.name AS name FROM sqlite_master m, pragma_table_info(m.name) c
           WHERE m.type = 'table' AND c.name LIKE '%project_id' ORDER BY 1`
        )
        .all() as { name: string }[];
      return rows.map(({ name }) => name);
    },
    /** Tables with a row that contains this text anywhere, found from the schema. */
    tablesContaining(text: string): string[] {
      const tables = sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as { name: string }[];
      return tables
        .map(({ name }) => name)
        .filter((name) => !name.startsWith('sqlite_') && !name.startsWith('search_index_'))
        .filter((name) =>
          JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()).includes(text)
        );
    },
  };
}

export type CatalogHarness = Awaited<ReturnType<typeof createCatalogHarness>>;

export function fakeViewStateClient(entries: MementoEntry[]): ViewStateClient {
  const find = (key: MementoModelKey) =>
    entries.find(
      (entry) =>
        entry.key.mementoId === key.mementoId &&
        entry.key.kind === key.kind &&
        entry.key.key === key.key
    );
  return {
    memento: {
      state: (key: MementoModelKey) => ({
        snapshot: async () => ({ data: find(key)?.row ?? null }),
      }),
      mutate: async (_: 'save', { key, input }: { key: MementoModelKey; input: MementoRow }) => {
        const existing = find(key);
        if (existing) existing.row = input;
        else entries.push({ key, row: input });
        return { success: true, data: undefined };
      },
    },
    deleteBySubject: async ({ kind, key }: { kind: string; key: string }) => {
      const kept = entries.filter((entry) => entry.key.kind !== kind || entry.key.key !== key);
      const deleted = entries.length - kept.length;
      entries.splice(0, entries.length, ...kept);
      return { success: true, data: { deleted } };
    },
  } as unknown as ViewStateClient;
}

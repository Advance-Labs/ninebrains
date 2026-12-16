import { ManualClock } from '@emdash/shared/testing';
import { remote, snapshot as readState } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  catalogContract,
  type CatalogSnapshot,
  type CreateProjectInput,
  type CreateTaskInput,
  type CreateTerminalInput,
} from '#runtimes/catalog/api';
import { createCatalogController } from './api/controller';
import { openSqliteCatalogStore } from './persistence/sqlite-catalog-store';
import { CatalogRuntime } from './runtime';
import { createInMemoryCatalogStore, type CatalogStore } from './store';

const stores = {
  'in-memory': () => createInMemoryCatalogStore(),
  SQLite: () => openSqliteCatalogStore(':memory:'),
};
let openStore: () => CatalogStore;
const open: { runtime: CatalogRuntime; store: CatalogStore }[] = [];

function setup() {
  const clock = new ManualClock(100);
  const store = openStore();
  const commits: unknown[] = [];
  let failure: Error | null = null;
  const recording: CatalogStore = {
    load: () => store.load(),
    commit(change) {
      if (failure) throw failure;
      commits.push(change);
      store.commit(change);
    },
    close: () => store.close(),
  };
  const runtime = new CatalogRuntime({ store: recording, clock });
  open.push({ runtime, store });
  return {
    runtime,
    commits,
    snapshot: () => store.load().snapshot,
    clock,
    failWith: (error: Error | null) => (failure = error),
  };
}

const project: CreateProjectInput = {
  id: 'p1',
  createdAt: 1,
  repositoryWorkspaceId: 'repo-1',
  name: 'Ninebrains',
};
const task: CreateTaskInput = {
  id: 't1',
  createdAt: 1,
  projectId: 'p1',
  name: 'Task',
  status: 'todo',
  statusChangedAt: 1,
  isPinned: false,
  archivedAt: null,
  linkedIssue: null,
  workspaceId: null,
  type: 'task',
  automationRunId: null,
  conversationLinks: [
    { conversationId: 'c1', projectId: 'p1', taskId: 't1', isInitialConversation: true },
  ],
};
const terminal: CreateTerminalInput = {
  id: 'x1',
  createdAt: 1,
  projectId: 'p1',
  taskId: 't1',
  name: 'Terminal',
  shellId: 'bash',
};
const { conversationLinks: initialLinks, ...importedTask } = task;

function seed() {
  const context = setup();
  context.runtime.createProject(project);
  context.runtime.createTask(task);
  context.runtime.createTerminal(terminal);
  return context;
}

async function publishedSnapshot(runtime: CatalogRuntime): Promise<CatalogSnapshot> {
  const wire = createTestWire(catalogContract, createCatalogController(runtime));
  const records = remote(catalogContract.records, wire.client.records);
  try {
    const state = records(undefined).states.snapshot;
    await state.refresh();
    const value = readState(state).value;
    if (!value) throw new Error('The catalog published nothing');
    return value;
  } finally {
    await records.dispose();
    wire.dispose();
  }
}

describe.each(Object.entries(stores))('CatalogRuntime with a %s store', (_name, create) => {
  beforeEach(() => {
    openStore = create;
  });

  // Whatever a test did, the stored catalog must be the one desktops were shown.
  afterEach(async () => {
    for (const { runtime, store } of open.splice(0)) {
      expect(store.load().snapshot).toEqual(await publishedSnapshot(runtime));
      runtime.dispose();
      store.close();
    }
  });

  it('returns the current record for a repeated create', () => {
    const { runtime, commits } = seed();
    runtime.updateTask({ id: 't1', patch: { name: 'Renamed' } });
    const before = commits.length;
    expect(runtime.createTask(task)).toMatchObject({
      success: true,
      data: { name: 'Renamed', revision: 2 },
    });
    expect(commits).toHaveLength(before);
  });

  it.each([
    ['projectId', { ...task, projectId: 'p2' }],
    ['type', { ...task, type: 'automation-run' }],
    ['automationRunId', { ...task, automationRunId: 'r1' }],
  ])('refuses a task create that changes %s', (field, input) => {
    const { runtime } = seed();
    expect(runtime.createTask(input)).toEqual({
      success: false,
      error: { type: 'conflict', kind: 'task', id: 't1', field },
    });
  });

  it('refuses project and terminal creates that change an immutable field', () => {
    const { runtime } = seed();
    expect(runtime.createProject({ ...project, repositoryWorkspaceId: 'other' })).toMatchObject({
      error: { type: 'conflict', field: 'repositoryWorkspaceId' },
    });
    expect(runtime.createTerminal({ ...terminal, shellId: 'zsh' })).toMatchObject({
      error: { type: 'conflict', field: 'shellId' },
    });
  });

  it('returns the canonical project for a repository already registered', () => {
    const { runtime, snapshot } = seed();
    expect(runtime.createProject({ ...project, id: 'p2', name: 'Other' })).toMatchObject({
      success: true,
      data: { id: 'p1', name: 'Ninebrains' },
    });
    expect(Object.keys(snapshot().projects)).toEqual(['p1']);
  });

  it('writes a task and its conversation links as one change', () => {
    const { commits, snapshot } = seed();
    expect(commits[1]).toMatchObject({ tasks: [{ id: 't1' }], conversationLinks: initialLinks });
    expect(snapshot().conversationLinks).toEqual({ c1: initialLinks[0] });
  });

  it('stamps statusChangedAt only when the status changes', async () => {
    const { runtime, clock } = seed();
    await clock.advanceTo(150);
    expect(runtime.updateTask({ id: 't1', patch: { isPinned: true } })).toMatchObject({
      data: { isPinned: true, statusChangedAt: 1, updatedAt: 150, revision: 2 },
    });
    await clock.advanceTo(200);
    expect(runtime.updateTask({ id: 't1', patch: { status: 'done' } })).toMatchObject({
      data: { statusChangedAt: 200, revision: 3 },
    });
  });

  it('keeps the revision for an identical patch', async () => {
    const { runtime, commits, clock } = seed();
    const linkedIssue = { version: '1', data: { id: 'ENG-1', title: 'x' } };
    runtime.updateTask({ id: 't1', patch: { linkedIssue } });
    const before = commits.length;
    await clock.advanceTo(150);
    const reordered = { data: { title: 'x', id: 'ENG-1' }, version: '1' };
    expect(
      runtime.updateTask({ id: 't1', patch: { linkedIssue: reordered, status: 'todo' } })
    ).toMatchObject({ data: { revision: 2, updatedAt: 100, statusChangedAt: 1 } });
    expect(commits).toHaveLength(before);
  });

  it('cascades removal, refuses to revive, and stays idempotent', () => {
    const { runtime, snapshot, commits } = seed();
    const { hostId } = snapshot();
    expect(runtime.remove({ kind: 'project', id: 'p1' })).toEqual({
      success: true,
      data: undefined,
    });
    expect(snapshot()).toEqual({
      hostId,
      projects: {},
      tasks: {},
      terminals: {},
      conversationLinks: {},
    });
    const before = commits.length;
    expect(runtime.remove({ kind: 'project', id: 'p1' }).success).toBe(true);
    expect(runtime.remove({ kind: 'task', id: 'never-existed' }).success).toBe(true);
    expect(commits).toHaveLength(before);

    expect(runtime.createProject(project)).toMatchObject({
      error: { type: 'deleted', kind: 'project', id: 'p1' },
    });
    expect(runtime.createTask(task)).toMatchObject({ error: { type: 'deleted', kind: 'task' } });
    expect(runtime.createTerminal(terminal)).toMatchObject({
      error: { type: 'deleted', kind: 'terminal' },
    });
    expect(runtime.updateTask({ id: 't1', patch: { name: 'x' } })).toMatchObject({
      error: { type: 'deleted', kind: 'task' },
    });
  });

  it('lets a conversation outlive its task, but not return to it', () => {
    const { runtime } = seed();
    runtime.remove({ kind: 'task', id: 't1' });
    runtime.createTask({ ...task, id: 't2', conversationLinks: [] });
    const link = { conversationId: 'c1', projectId: 'p1', isInitialConversation: false };
    expect(runtime.linkConversation({ ...link, taskId: 't1' })).toMatchObject({
      error: { type: 'deleted', kind: 'task', id: 't1' },
    });
    expect(runtime.linkConversation({ ...link, taskId: 't2' }).success).toBe(true);
    runtime.remove({ kind: 'conversation-link', id: 'c1' });
    expect(runtime.linkConversation({ ...link, taskId: 't2' })).toMatchObject({
      error: { type: 'deleted', kind: 'conversation-link', id: 'c1' },
    });
  });

  it('reports missing records and parents', () => {
    const { runtime } = setup();
    expect(runtime.createTask(task)).toEqual({
      success: false,
      error: { type: 'not-found', kind: 'project', id: 'p1' },
    });
    expect(runtime.createTerminal(terminal)).toMatchObject({
      error: { type: 'not-found', kind: 'task', id: 't1' },
    });
    expect(runtime.updateProject({ id: 'p1', patch: { name: 'x' } })).toMatchObject({
      error: { type: 'not-found', kind: 'project', id: 'p1' },
    });
  });

  it('imports as one change, mapping children to the canonical project', () => {
    const { runtime, commits, snapshot } = setup();
    runtime.createProject(project);
    const input = {
      projects: [{ ...project, id: 'mac-p', name: 'Loses' }],
      tasks: [{ ...importedTask, projectId: 'mac-p' }],
      terminals: [{ ...terminal, projectId: 'mac-p' }],
      conversationLinks: initialLinks.map((link) => ({ ...link, projectId: 'mac-p' })),
    };
    expect(runtime.importBatch(input)).toEqual({
      success: true,
      data: { projectIds: { 'mac-p': 'p1' }, skippedDeleted: [] },
    });
    expect(commits).toHaveLength(2);
    expect(snapshot().projects['p1']?.name).toBe('Ninebrains');
    expect(snapshot().tasks['t1']?.projectId).toBe('p1');
    expect(snapshot().terminals['x1']?.projectId).toBe('p1');
    expect(snapshot().conversationLinks['c1']?.projectId).toBe('p1');

    expect(runtime.importBatch(input).success).toBe(true);
    expect(commits).toHaveLength(2);
  });

  it('skips deleted items and their children when importing', () => {
    const { runtime, snapshot } = seed();
    runtime.remove({ kind: 'task', id: 't1' });
    expect(
      runtime.importBatch({
        projects: [project],
        tasks: [importedTask],
        terminals: [{ ...terminal, id: 'x2' }],
        conversationLinks: initialLinks,
      })
    ).toEqual({
      success: true,
      data: {
        projectIds: { p1: 'p1' },
        skippedDeleted: [
          { kind: 'task', id: 't1' },
          { kind: 'terminal', id: 'x2' },
          { kind: 'conversation-link', id: 'c1' },
        ],
      },
    });
    expect(snapshot().tasks).toEqual({});
  });

  it('imports nothing when a parent is missing', () => {
    const { runtime, snapshot } = setup();
    expect(
      runtime.importBatch({
        projects: [project],
        tasks: [{ ...importedTask, projectId: 'unknown' }],
        terminals: [],
        conversationLinks: [],
      })
    ).toMatchObject({ error: { type: 'not-found', kind: 'project', id: 'unknown' } });
    expect(snapshot().projects).toEqual({});
  });

  it('changes nothing when the store cannot commit', () => {
    const { runtime, failWith } = seed();
    failWith(new Error('disk full'));
    expect(runtime.updateTask({ id: 't1', patch: { name: 'Lost' } })).toEqual({
      success: false,
      error: { type: 'io', message: 'disk full' },
    });
    failWith(null);
    expect(runtime.createTask(task)).toMatchObject({ data: { name: 'Task', revision: 1 } });
  });
});

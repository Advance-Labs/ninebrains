import { describe, expect, it } from 'vitest';
import { catalogErrorSchema } from './errors';
import {
  catalogSnapshotSchema,
  createTaskInputSchema,
  importBatchInputSchema,
  updateTaskInputSchema,
} from './schemas';

const project = {
  id: 'p1',
  createdAt: 1,
  updatedAt: 2,
  revision: 1,
  repositoryWorkspaceId: 'repo-1',
  name: 'Ninebrains',
};
const task = {
  id: 't1',
  createdAt: 1,
  updatedAt: 2,
  revision: 3,
  projectId: 'p1',
  name: 'Task',
  status: 'in_progress',
  statusChangedAt: 2,
  isPinned: false,
  archivedAt: null,
  linkedIssue: { version: '1', data: { id: 'ENG-1' } },
  workspaceId: null,
  type: 'task',
  automationRunId: null,
};
const terminal = {
  id: 'x1',
  createdAt: 1,
  updatedAt: 2,
  revision: 1,
  projectId: 'p1',
  taskId: 't1',
  name: 'Terminal 1',
  shellId: 'bash',
};
const link = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  isInitialConversation: true,
};

function overTheWire(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe('catalog schemas', () => {
  it('round-trips a full snapshot', () => {
    const snapshot = {
      hostId: 'b6b8a1f4-6a9e-4c27-8b4f-0b8f6f1f1a10',
      projects: { p1: project },
      tasks: { t1: task },
      terminals: { x1: terminal },
      conversationLinks: { c1: link },
    };
    expect(catalogSnapshotSchema.parse(overTheWire(snapshot))).toEqual(snapshot);
  });

  it('keeps host-owned fields out of create and import inputs', () => {
    const created = createTaskInputSchema.parse({ ...task, conversationLinks: [link] });
    expect(created).not.toHaveProperty('revision');
    expect(created).not.toHaveProperty('updatedAt');
    expect(created.conversationLinks).toEqual([link]);
    const batch = importBatchInputSchema.parse({
      projects: [project],
      tasks: [task],
      terminals: [terminal],
      conversationLinks: [link],
    });
    expect(batch.projects[0]).not.toHaveProperty('revision');
  });

  it('keeps only fields present in a patch, and keeps an explicit null', () => {
    const input = { id: 't1', patch: { archivedAt: null } };
    expect(updateTaskInputSchema.parse(overTheWire(input))).toEqual(input);
  });

  it('round-trips every error', () => {
    for (const error of [
      { type: 'not-found', kind: 'task', id: 't1' },
      { type: 'deleted', kind: 'project', id: 'p1' },
      { type: 'conflict', kind: 'terminal', id: 'x1', field: 'shellId' },
      { type: 'io', message: 'disk full' },
    ]) {
      expect(catalogErrorSchema.parse(overTheWire(error))).toEqual(error);
    }
  });
});

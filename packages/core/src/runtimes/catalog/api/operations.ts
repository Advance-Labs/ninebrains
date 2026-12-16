import { err, ok, type Result } from '@emdash/shared';
import type { CatalogError } from './errors';
import type {
  CatalogConversationLink,
  CatalogKind,
  CatalogProject,
  CatalogRecordRef,
  CatalogSnapshot,
  CatalogTask,
  CatalogTerminal,
  CreateProjectInput,
  CreateTaskInput,
  CreateTerminalInput,
  ImportBatchInput,
  ImportBatchResult,
  RemoveInput,
  UpdateProjectInput,
  UpdateTaskInput,
  UpdateTerminalInput,
} from './schemas';

/** A deleted id. Kept forever so a late create cannot revive it. */
export type CatalogTombstone = CatalogRecordRef & { deletedAt: number };

export type CatalogData = {
  snapshot: CatalogSnapshot;
  tombstones: readonly CatalogTombstone[];
};

/** What one mutation writes. A store applies all of it in one transaction, removals first. */
export type CatalogChange = {
  removed: CatalogRecordRef[];
  tombstones: CatalogTombstone[];
  projects: CatalogProject[];
  tasks: CatalogTask[];
  terminals: CatalogTerminal[];
  conversationLinks: CatalogConversationLink[];
};

/** `change` is null when the request was valid but nothing needs writing. */
export type CatalogOutcome<T> = { value: T; change: CatalogChange | null };
export type CatalogOperationResult<T> = Result<CatalogOutcome<T>, CatalogError>;

/*
 * The catalog's rules as pure functions over the current data. They perform no I/O, so the host
 * runtime and the desktop's fake gateway share one definition of them.
 */

export function createCatalogProject(
  data: CatalogData,
  input: CreateProjectInput,
  now: number
): CatalogOperationResult<CatalogProject> {
  const existing = data.snapshot.projects[input.id];
  if (existing) {
    return existing.repositoryWorkspaceId === input.repositoryWorkspaceId
      ? unchanged(existing)
      : conflict('project', input.id, 'repositoryWorkspaceId');
  }
  if (isDeleted(data, 'project', input.id)) return deleted('project', input.id);
  const canonical = Object.values(data.snapshot.projects).find(
    (project) => project.repositoryWorkspaceId === input.repositoryWorkspaceId
  );
  if (canonical) return unchanged(canonical);
  const project = newRecord(input, now);
  return changed(project, { projects: [project] });
}

export function updateCatalogProject(
  data: CatalogData,
  { id, patch }: UpdateProjectInput,
  now: number
): CatalogOperationResult<CatalogProject> {
  const existing = data.snapshot.projects[id];
  if (!existing) return missing(data, 'project', id);
  const project = applyPatch(existing, patch, now);
  return project ? changed(project, { projects: [project] }) : unchanged(existing);
}

export function createCatalogTask(
  data: CatalogData,
  { conversationLinks, ...input }: CreateTaskInput,
  now: number
): CatalogOperationResult<CatalogTask> {
  const existing = data.snapshot.tasks[input.id];
  if (existing) {
    const field = firstDifference(existing, input, ['projectId', 'type', 'automationRunId']);
    return field ? conflict('task', input.id, field) : unchanged(existing);
  }
  if (isDeleted(data, 'task', input.id)) return deleted('task', input.id);
  if (!data.snapshot.projects[input.projectId]) return missing(data, 'project', input.projectId);
  for (const link of conversationLinks) {
    const id = link.conversationId;
    if (link.taskId !== input.id) return conflict('conversation-link', id, 'taskId');
    if (link.projectId !== input.projectId) return conflict('conversation-link', id, 'projectId');
    if (isDeleted(data, 'conversation-link', id)) return deleted('conversation-link', id);
  }
  const task = newRecord({ ...input, linkedIssue: input.linkedIssue ?? null }, now);
  return changed(task, { tasks: [task], conversationLinks });
}

export function updateCatalogTask(
  data: CatalogData,
  { id, patch }: UpdateTaskInput,
  now: number
): CatalogOperationResult<CatalogTask> {
  const existing = data.snapshot.tasks[id];
  if (!existing) return missing(data, 'task', id);
  const statusChanged = patch.status !== undefined && patch.status !== existing.status;
  const task = applyPatch(
    existing,
    statusChanged ? { ...patch, statusChangedAt: now } : patch,
    now
  );
  return task ? changed(task, { tasks: [task] }) : unchanged(existing);
}

export function createCatalogTerminal(
  data: CatalogData,
  input: CreateTerminalInput,
  now: number
): CatalogOperationResult<CatalogTerminal> {
  const existing = data.snapshot.terminals[input.id];
  if (existing) {
    const field = firstDifference(existing, input, ['projectId', 'taskId', 'shellId']);
    return field ? conflict('terminal', input.id, field) : unchanged(existing);
  }
  if (isDeleted(data, 'terminal', input.id)) return deleted('terminal', input.id);
  const task = data.snapshot.tasks[input.taskId];
  if (!task) return missing(data, 'task', input.taskId);
  if (task.projectId !== input.projectId) return conflict('terminal', input.id, 'projectId');
  const terminal = newRecord(input, now);
  return changed(terminal, { terminals: [terminal] });
}

export function updateCatalogTerminal(
  data: CatalogData,
  { id, patch }: UpdateTerminalInput,
  now: number
): CatalogOperationResult<CatalogTerminal> {
  const existing = data.snapshot.terminals[id];
  if (!existing) return missing(data, 'terminal', id);
  const terminal = applyPatch(existing, patch, now);
  return terminal ? changed(terminal, { terminals: [terminal] }) : unchanged(existing);
}

/** Sets the conversation's task, moving it if it was linked elsewhere. */
export function linkCatalogConversation(
  data: CatalogData,
  link: CatalogConversationLink
): CatalogOperationResult<CatalogConversationLink> {
  const id = link.conversationId;
  if (isDeleted(data, 'conversation-link', id)) return deleted('conversation-link', id);
  const task = data.snapshot.tasks[link.taskId];
  if (!task) return missing(data, 'task', link.taskId);
  if (task.projectId !== link.projectId) return conflict('conversation-link', id, 'projectId');
  const existing = data.snapshot.conversationLinks[id];
  if (existing && sameJson(existing, link)) return unchanged(existing);
  return changed(link, { conversationLinks: [link] });
}

/**
 * Removes a record and its children. Idempotent. Links removed along with their task get no
 * tombstone: the conversation outlives the task and may be linked to another one, while a late
 * link to the deleted task is still refused by the task's own tombstone.
 */
export function removeFromCatalog(
  data: CatalogData,
  { kind, id }: RemoveInput,
  now: number
): CatalogOperationResult<void> {
  const { projects, tasks, terminals, conversationLinks } = data.snapshot;
  const removed: CatalogRecordRef[] = [];
  const tombstones: CatalogTombstone[] = [];
  const bury = (ref: CatalogRecordRef) => {
    removed.push(ref);
    tombstones.push({ ...ref, deletedAt: now });
  };

  const taskIds = new Set<string>();
  switch (kind) {
    case 'project':
      if (!projects[id]) break;
      bury({ kind, id });
      for (const task of Object.values(tasks)) {
        if (task.projectId === id) taskIds.add(task.id);
      }
      break;
    case 'task':
      if (tasks[id]) taskIds.add(id);
      break;
    case 'terminal':
      if (terminals[id]) bury({ kind, id });
      break;
    case 'conversation-link':
      if (conversationLinks[id]) bury({ kind, id });
      break;
  }
  for (const taskId of taskIds) bury({ kind: 'task', id: taskId });
  for (const terminal of Object.values(terminals)) {
    if (taskIds.has(terminal.taskId)) bury({ kind: 'terminal', id: terminal.id });
  }
  for (const link of Object.values(conversationLinks)) {
    if (!taskIds.has(link.taskId)) continue;
    removed.push({ kind: 'conversation-link', id: link.conversationId });
  }
  return removed.length > 0
    ? changed(undefined, { removed, tombstones })
    : unchanged<void>(undefined);
}

/**
 * Adds everything the host does not know yet. Existing records win. Children follow their project
 * to its canonical id. A parent that is in neither the batch nor the host fails the whole batch.
 */
export function importIntoCatalog(
  data: CatalogData,
  input: ImportBatchInput,
  now: number
): CatalogOperationResult<ImportBatchResult> {
  const projectIds: Record<string, string> = {};
  const skippedDeleted: CatalogRecordRef[] = [];
  const skipped = new Set<string>();
  const change = emptyChange();
  const projects = { ...data.snapshot.projects };
  const tasks = { ...data.snapshot.tasks };
  const terminals = { ...data.snapshot.terminals };
  const conversationLinks = { ...data.snapshot.conversationLinks };
  const skip = (kind: CatalogKind, id: string) => {
    skipped.add(`${kind}:${id}`);
    skippedDeleted.push({ kind, id });
  };
  const refused = (kind: CatalogKind, id: string) =>
    skipped.has(`${kind}:${id}`) || isDeleted(data, kind, id);

  const byRepository = new Map(
    Object.values(projects).map((project) => [project.repositoryWorkspaceId, project])
  );
  for (const item of input.projects) {
    if (isDeleted(data, 'project', item.id)) {
      skip('project', item.id);
      continue;
    }
    const known = projects[item.id] ?? byRepository.get(item.repositoryWorkspaceId);
    if (known) {
      projectIds[item.id] = known.id;
      continue;
    }
    const project = newRecord(item, now);
    projects[project.id] = project;
    byRepository.set(project.repositoryWorkspaceId, project);
    projectIds[project.id] = project.id;
    change.projects.push(project);
  }

  for (const item of input.tasks) {
    if (tasks[item.id]) continue;
    const projectId = projectIds[item.projectId] ?? item.projectId;
    if (!projects[projectId]) {
      if (!refused('project', projectId)) return missing(data, 'project', projectId);
      skip('task', item.id);
    } else if (isDeleted(data, 'task', item.id)) {
      skip('task', item.id);
    } else {
      const task = newRecord({ ...item, projectId, linkedIssue: item.linkedIssue ?? null }, now);
      tasks[task.id] = task;
      change.tasks.push(task);
    }
  }

  for (const item of input.terminals) {
    if (terminals[item.id]) continue;
    const task = tasks[item.taskId];
    if (!task) {
      if (!refused('task', item.taskId)) return missing(data, 'task', item.taskId);
      skip('terminal', item.id);
    } else if (isDeleted(data, 'terminal', item.id)) {
      skip('terminal', item.id);
    } else {
      const terminal = newRecord({ ...item, projectId: task.projectId }, now);
      terminals[terminal.id] = terminal;
      change.terminals.push(terminal);
    }
  }

  for (const item of input.conversationLinks) {
    const id = item.conversationId;
    if (conversationLinks[id]) continue;
    const task = tasks[item.taskId];
    if (!task) {
      if (!refused('task', item.taskId)) return missing(data, 'task', item.taskId);
      skip('conversation-link', id);
    } else if (isDeleted(data, 'conversation-link', id)) {
      skip('conversation-link', id);
    } else {
      const link = { ...item, projectId: task.projectId };
      conversationLinks[id] = link;
      change.conversationLinks.push(link);
    }
  }

  const writes =
    change.projects.length +
    change.tasks.length +
    change.terminals.length +
    change.conversationLinks.length;
  return ok({ value: { projectIds, skippedDeleted }, change: writes > 0 ? change : null });
}

/** The data after `change`. Never mutates its input. */
export function applyCatalogChange(data: CatalogData, change: CatalogChange): CatalogData {
  const projects = { ...data.snapshot.projects };
  const tasks = { ...data.snapshot.tasks };
  const terminals = { ...data.snapshot.terminals };
  const conversationLinks = { ...data.snapshot.conversationLinks };
  const collections = {
    project: projects,
    task: tasks,
    terminal: terminals,
    'conversation-link': conversationLinks,
  } as const;
  for (const { kind, id } of change.removed) delete collections[kind][id];
  for (const project of change.projects) projects[project.id] = project;
  for (const task of change.tasks) tasks[task.id] = task;
  for (const terminal of change.terminals) terminals[terminal.id] = terminal;
  for (const link of change.conversationLinks) conversationLinks[link.conversationId] = link;
  return {
    snapshot: { hostId: data.snapshot.hostId, projects, tasks, terminals, conversationLinks },
    tombstones: [...data.tombstones, ...change.tombstones],
  };
}

export function emptyCatalogData(hostId: string): CatalogData {
  return {
    snapshot: { hostId, projects: {}, tasks: {}, terminals: {}, conversationLinks: {} },
    tombstones: [],
  };
}

function emptyChange(): CatalogChange {
  return {
    removed: [],
    tombstones: [],
    projects: [],
    tasks: [],
    terminals: [],
    conversationLinks: [],
  };
}

function changed<T>(value: T, change: Partial<CatalogChange>): CatalogOperationResult<T> {
  return ok({ value, change: { ...emptyChange(), ...change } });
}

function unchanged<T>(value: T): CatalogOperationResult<T> {
  return ok({ value, change: null });
}

function missing(data: CatalogData, kind: CatalogKind, id: string): Result<never, CatalogError> {
  return isDeleted(data, kind, id) ? deleted(kind, id) : err({ type: 'not-found', kind, id });
}

function deleted(kind: CatalogKind, id: string): Result<never, CatalogError> {
  return err({ type: 'deleted', kind, id });
}

function conflict(kind: CatalogKind, id: string, field: string): Result<never, CatalogError> {
  return err({ type: 'conflict', kind, id, field });
}

function isDeleted(data: CatalogData, kind: CatalogKind, id: string): boolean {
  return data.tombstones.some((tombstone) => tombstone.kind === kind && tombstone.id === id);
}

type HostOwned = { updatedAt: number; revision: number };

function newRecord<T extends object>(input: T, now: number): T & HostOwned {
  return { ...input, updatedAt: now, revision: 1 };
}

/** The patched record, or null when the patch changes nothing. */
function applyPatch<T extends HostOwned>(record: T, patch: Partial<T>, now: number): T | null {
  const changes = Object.entries(patch).filter(
    ([field, value]) => value !== undefined && !sameJson(value, record[field as keyof T])
  );
  if (changes.length === 0) return null;
  return {
    ...record,
    ...Object.fromEntries(changes),
    updatedAt: now,
    revision: record.revision + 1,
  };
}

function firstDifference<T extends object>(
  existing: T,
  input: Partial<T>,
  fields: readonly (keyof T & string)[]
): string | undefined {
  return fields.find((field) => existing[field] !== input[field]);
}

/** Structural equality for JSON values, ignoring key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a);
  const right = new Map<string, unknown>(Object.entries(b));
  return (
    left.length === right.size &&
    left.every(([key, value]) => right.has(key) && sameJson(value, right.get(key)))
  );
}

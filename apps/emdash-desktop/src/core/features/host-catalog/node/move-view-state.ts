import { z } from 'zod';
import {
  gatesPrefsIndexMemento,
  gatesProjectPrefsMemento,
} from '@core/features/gates/contributions/mementos';
import {
  packsPrefsIndexMemento,
  packsProjectPrefsMemento,
} from '@core/features/packs/contributions/mementos';
import {
  plannerCanvasSubject,
  plannerViewportMemento,
} from '@core/features/planner/contributions/mementos';
import {
  projectViewMemento,
  workspaceChromeMemento,
} from '@core/features/projects/contributions/mementos';
import { projectSubject } from '@core/features/projects/contributions/subject';
import { taskPaneLayoutMemento } from '@core/features/tasks/contributions/mementos';
import { taskSubject } from '@core/features/tasks/contributions/subject';
import { workbenchSidebarMemento } from '@core/features/workbench/contributions/mementos';
import type { MementoModelKey, MementoRow } from '@core/primitives/mementos/api';
import {
  workbenchHistoryMemento,
  workbenchNavigationMemento,
} from '@core/primitives/navigation/api/mementos';
import { appSubject, subjectSchema } from '@core/primitives/subjects/api';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';

export type ViewStateClient = Pick<MementosRuntimeClient, 'memento' | 'deleteBySubject'>;

/** Stored under the project's own id. */
const PROJECT_MEMENTOS = [
  projectViewMemento,
  workspaceChromeMemento,
  gatesProjectPrefsMemento,
  packsProjectPrefsMemento,
];

/**
 * Stored once for the app, naming projects inside the value. `lanes.grid` and `brain.sessions` are
 * left out: lanes and Brain sessions only run on local projects, whose ids never change.
 */
const APP_MEMENTOS = [
  gatesPrefsIndexMemento,
  packsPrefsIndexMemento,
  workbenchSidebarMemento,
  workbenchNavigationMemento,
  workbenchHistoryMemento,
];

/** The planner's document rows (`features/planner/node/canvas-store.ts`) have no definition. */
const CANVAS_INDEX = { mementoId: 'planner.canvas-index', kind: 'planner-project' };
const CANVAS_DOC_ID = 'planner.canvas-doc';
const canvasIndexSchema = z.array(z.looseObject({ canvasId: z.string() }));

export type MoveViewStateInput = {
  client: ViewStateClient;
  fromProjectId: string;
  toProjectId: string;
  /** The tasks that moved with the project; their tabs can name it. */
  taskIds: readonly string[];
};

/**
 * Moves stored view state from a merged project id to its replacement. Destination values win.
 * Safe to repeat after a partial run; the old rows go last.
 */
export async function moveProjectViewState(input: MoveViewStateInput): Promise<void> {
  const { client, fromProjectId: from, toProjectId: to } = input;
  const source = projectSubject({ projectId: from });
  const target = projectSubject({ projectId: to });

  for (const { id } of PROJECT_MEMENTOS) {
    await copy(client, { mementoId: id, ...plain(source) }, { mementoId: id, ...plain(target) });
  }
  for (const { id } of APP_MEMENTOS) {
    await rewrite(client, { mementoId: id, ...plain(appSubject({})) }, from, to);
  }
  for (const taskId of input.taskIds) {
    const key = { mementoId: taskPaneLayoutMemento.id, ...plain(taskSubject({ taskId })) };
    await rewrite(client, key, from, to);
  }
  await moveCanvases(client, from, to);

  await remove(client, source);
}

async function moveCanvases(client: ViewStateClient, from: string, to: string): Promise<void> {
  const sourceKey = { ...CANVAS_INDEX, key: from };
  const sourceRow = await read(client, sourceKey);
  if (!sourceRow) return;
  const canvases = parseIndex(sourceRow);
  for (const { canvasId } of canvases) {
    const source = plain(plannerCanvasSubject({ projectId: from, canvasId }));
    const target = plain(plannerCanvasSubject({ projectId: to, canvasId }));
    await copy(
      client,
      { mementoId: CANVAS_DOC_ID, ...source },
      { mementoId: CANVAS_DOC_ID, ...target },
      (data) => replaceId(data, from, to)
    );
    await copy(
      client,
      { mementoId: plannerViewportMemento.id, ...source },
      { mementoId: plannerViewportMemento.id, ...target }
    );
  }
  const targetKey = { ...CANVAS_INDEX, key: to };
  const targetRow = await read(client, targetKey);
  const existing = targetRow ? parseIndex(targetRow) : [];
  const known = new Set(existing.map((canvas) => canvas.canvasId));
  const merged = [...existing, ...canvases.filter((canvas) => !known.has(canvas.canvasId))];
  await write(client, targetKey, { ...sourceRow, data: JSON.stringify(merged) });

  for (const { canvasId } of canvases) {
    await remove(client, plannerCanvasSubject({ projectId: from, canvasId }));
  }
  await remove(client, { kind: CANVAS_INDEX.kind, key: from });
}

function parseIndex(row: MementoRow) {
  try {
    const parsed = canvasIndexSchema.safeParse(JSON.parse(row.data));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function plain(subject: { kind: string; key: string }): { kind: string; key: string } {
  return { kind: subject.kind, key: subject.key };
}

async function copy(
  client: ViewStateClient,
  from: MementoModelKey,
  to: MementoModelKey,
  transform: (data: string) => string = (data) => data
): Promise<void> {
  const row = await read(client, from);
  if (!row || (await read(client, to))) return;
  await write(client, to, { ...row, data: transform(row.data) });
}

async function rewrite(
  client: ViewStateClient,
  key: MementoModelKey,
  from: string,
  to: string
): Promise<void> {
  const row = await read(client, key);
  if (!row) return;
  const data = replaceId(row.data, from, to);
  if (data !== row.data) await write(client, key, { ...row, data });
}

/** Replaces whole string values and object keys equal to `from`. Leaves unreadable data alone. */
function replaceId(data: string, from: string, to: string): string {
  if (!data.includes(from)) return data;
  try {
    return JSON.stringify(replaceIn(JSON.parse(data), from, to));
  } catch {
    return data;
  }
}

function replaceIn(value: unknown, from: string, to: string): unknown {
  if (value === from) return to;
  if (Array.isArray(value)) {
    const items = value.map((item) => replaceIn(item, from, to));
    // Project lists are sets: a value already naming both ids must not name one twice.
    return value.includes(from) ? items.filter((item, i) => items.indexOf(item) === i) : items;
  }
  if (value === null || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const next = replaceIn(item, from, to);
    const name = key === from ? to : key;
    const taken = result[name];
    if (Array.isArray(taken) && Array.isArray(next)) {
      result[name] = key === from ? union(taken, next) : union(next, taken);
    } else if (taken === undefined || key !== from) {
      result[name] = next;
    }
  }
  return result;
}

function union(first: unknown[], second: unknown[]): unknown[] {
  return [...new Set([...first, ...second])];
}

async function read(client: ViewStateClient, key: MementoModelKey): Promise<MementoRow | null> {
  return (await client.memento.state(key, 'value').snapshot()).data;
}

async function write(
  client: ViewStateClient,
  key: MementoModelKey,
  row: MementoRow
): Promise<void> {
  const result = await client.memento.mutate('save', {
    key,
    input: { ...row, updatedAt: Date.now() },
  });
  if (!result.success) throw new Error(result.error.message);
}

async function remove(
  client: ViewStateClient,
  subject: { kind: string; key: string }
): Promise<void> {
  const result = await client.deleteBySubject(subjectSchema.parse(subject));
  if (!result.success) throw new Error(result.error.message);
}

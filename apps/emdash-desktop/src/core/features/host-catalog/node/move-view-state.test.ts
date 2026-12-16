import { beforeEach, describe, expect, it } from 'vitest';
import type { MementoModelKey, MementoRow } from '@core/primitives/mementos/api';
import { moveProjectViewState } from './move-view-state';
import { fakeViewStateClient } from './testing/catalog-harness';

describe('moveProjectViewState', () => {
  let entries: { key: MementoModelKey; row: MementoRow }[];

  beforeEach(() => {
    entries = [];
  });

  const put = (mementoId: string, kind: string, key: string, data: unknown) =>
    entries.push({
      key: { mementoId, kind, key },
      row: { version: '1', data: JSON.stringify(data), updatedAt: 1 },
    });
  const get = (mementoId: string, key: string): unknown => {
    const entry = entries.find((item) => item.key.mementoId === mementoId && item.key.key === key);
    return entry ? JSON.parse(entry.row.data) : undefined;
  };
  const move = () =>
    moveProjectViewState({
      client: fakeViewStateClient(entries),
      fromProjectId: 'old',
      toProjectId: 'new',
      taskIds: ['t1'],
    });

  it('moves project rows, the sidebar, navigation, open tabs and planner canvases', async () => {
    put('projects.workspace-chrome', 'project', 'old', { open: true });
    put('gates.project-prefs', 'project', 'old', { rigor: 'strict' });
    put('packs.prefs-index', 'app', '', { projectIds: ['old', 'new'] });
    put('workbench.sidebar', 'app', '', {
      projectOrder: ['a', 'old', 'b'],
      taskOrderByProject: { old: ['t1'], new: ['t2'] },
    });
    put('workbench.navigation', 'app', '', { viewParams: { projectId: 'old' } });
    put('tasks.pane-layout', 'task', 't1', { tabs: [{ session: { projectId: 'old' } }] });
    put('planner.canvas-index', 'planner-project', 'old', [{ canvasId: 'c', title: 'C' }]);
    put('planner.canvas-doc', 'planner-canvas', 'old/c', { projectId: 'old', canvasId: 'c' });
    put('planner.viewport', 'planner-canvas', 'old/c', { x: 5 });

    await move();

    expect(get('projects.workspace-chrome', 'new')).toEqual({ open: true });
    expect(get('gates.project-prefs', 'new')).toEqual({ rigor: 'strict' });
    expect(get('packs.prefs-index', '')).toEqual({ projectIds: ['new'] });
    expect(get('workbench.sidebar', '')).toEqual({
      projectOrder: ['a', 'new', 'b'],
      taskOrderByProject: { new: ['t2', 't1'] },
    });
    expect(get('workbench.navigation', '')).toEqual({ viewParams: { projectId: 'new' } });
    expect(get('tasks.pane-layout', 't1')).toEqual({ tabs: [{ session: { projectId: 'new' } }] });
    expect(get('planner.canvas-index', 'new')).toEqual([{ canvasId: 'c', title: 'C' }]);
    expect(get('planner.canvas-doc', 'new/c')).toEqual({ projectId: 'new', canvasId: 'c' });
    expect(get('planner.viewport', 'new/c')).toEqual({ x: 5 });
    expect(JSON.stringify(entries)).not.toContain('old');
  });

  it('keeps what the surviving project already stores, and can run twice', async () => {
    put('projects.view', 'project', 'old', { tab: 'old-tab' });
    put('projects.view', 'project', 'new', { tab: 'kept' });

    await move();
    const once = structuredClone(entries);
    await move();

    expect(get('projects.view', 'new')).toEqual({ tab: 'kept' });
    expect(entries).toEqual(once);
  });

  it('leaves unreadable data alone', async () => {
    entries.push({
      key: { mementoId: 'workbench.sidebar', kind: 'app', key: '' },
      row: { version: '1', data: '{old', updatedAt: 1 },
    });
    await move();
    expect(entries[0]?.row.data).toBe('{old');
  });
});

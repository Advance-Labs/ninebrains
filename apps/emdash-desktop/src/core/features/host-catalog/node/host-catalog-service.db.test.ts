import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationWireEvents } from '@core/features/conversations/api/node';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { terminalWireEvents } from '@core/features/terminals/api/node';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { CREATE_HOLD_MS, REMOVE_HOLD_MS } from './local-writes';
import {
  catalogProject,
  catalogTask,
  createCatalogHarness,
  CREATED_AT,
  HOST,
  type CatalogHarness,
} from './testing/catalog-harness';

const link = (conversationId: string, taskId: string, projectId: string) => ({
  conversationId,
  taskId,
  projectId,
  isInitialConversation: false,
});

describe('HostCatalogService', () => {
  let h: CatalogHarness;
  const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 3000 });

  beforeEach(async () => {
    h = await createCatalogHarness();
  });

  /** The ids in every batch the host receives from now on. */
  function countBatches() {
    const batches: { projects: string[]; tasks: string[]; terminals: string[] }[] = [];
    const importBatch = h.runtime.importBatch;
    h.runtime.importBatch = (input) => {
      const ids = (records: { id: string }[]) => records.map(({ id }) => id);
      batches.push({
        projects: ids(input.projects),
        tasks: ids(input.tasks),
        terminals: ids(input.terminals),
      });
      return importBatch(input);
    };
    return batches;
  }

  afterEach(async () => {
    vi.useRealTimers();
    await h.dispose();
  });

  describe('import', () => {
    it('gives the host every record once and changes no local row', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      h.addTerminal('x1', 't1', 'p1');
      h.addConversation('c1', 't1', 'p1');
      const rows = () => [h.row('projects', 'p1'), h.row('tasks', 't1'), h.row('terminals', 'x1')];
      const before = rows();

      await h.service.attachHost(HOST);
      await h.service.attachHost(HOST);

      const snapshot = await h.snapshot();
      expect(Object.keys(snapshot.projects)).toEqual(['p1']);
      expect(snapshot.tasks['t1']?.revision).toBe(1);
      expect(Object.keys(snapshot.terminals)).toEqual(['x1']);
      expect(snapshot.conversationLinks['c1']).toMatchObject({ taskId: 't1', projectId: 'p1' });
      expect(rows()).toEqual(before);
      expect(h.errors).toEqual([]);
    });

    it('loads the catalog on a computer with no projects', async () => {
      h.runtime.createProject(catalogProject('p1'));
      h.runtime.createTask(catalogTask('t1', 'p1'));

      await h.service.attachHost(HOST);

      expect(h.ids('projects')).toEqual(['p1']);
      expect(h.ids('tasks')).toEqual(['t1']);
    });

    it('imports again into a replaced host and keeps every row', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      await h.service.attachHost(HOST);
      h.runtime.createTask(catalogTask('t2', 'p1'));
      await eventually(() => expect(h.ids('tasks')).toEqual(['t1', 't2']));

      await h.replaceHost();
      await h.service.attachHost(HOST);

      expect(h.ids('projects')).toEqual(['p1']);
      expect(h.ids('tasks')).toEqual(['t1', 't2']);
      expect(Object.keys((await h.snapshot()).tasks).sort()).toEqual(['t1', 't2']);
      expect(h.errors).toEqual([]);
    });

    it('applies nothing while the host refuses the import', async () => {
      h.addProject('p1');
      h.runtime.createProject(catalogProject('p9'));
      vi.spyOn(h.runtime, 'importBatch').mockReturnValue({
        success: false,
        error: { type: 'io', message: 'disk full' },
      });

      await h.service.attachHost(HOST);

      expect(h.ids('projects')).toEqual(['p1']);
      expect(h.errors).toHaveLength(1);
    });

    it('offers rows made while the host had no catalog instead of removing them', async () => {
      h.addProject('p1');
      await h.service.attachHost(HOST);
      h.host.agreedMinor = 0;
      await h.service.attachHost(HOST);
      h.addTask('t-offline', 'p1');
      h.host.agreedMinor = 1;
      await h.service.attachHost(HOST);

      expect(h.ids('tasks')).toEqual(['t-offline']);
      expect((await h.snapshot()).tasks['t-offline']).toBeDefined();
    });

    it('removes a row deleted on the host while this computer was away', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      await h.service.attachHost(HOST);
      h.service.detachHost(HOST);
      h.runtime.remove({ kind: 'task', id: 't1' });

      await h.service.attachHost(HOST);

      expect(h.ids('tasks')).toEqual([]);
      expect(h.ids('projects')).toEqual(['p1']);
    });
  });

  describe('merge', () => {
    beforeEach(() => {
      h.runtime.createProject(catalogProject('host-p', 'ws-shared'));
      h.addProject('old-p', 'ws-shared');
      h.mementos.push({
        key: { mementoId: 'projects.view', kind: 'project', key: 'old-p' },
        row: { version: '1', data: '{"version":"1"}', updatedAt: 1 },
      });
    });

    it('moves every row that names the old project id', async () => {
      h.addTask('t1', 'old-p');
      h.addTerminal('x1', 't1', 'old-p');
      h.addConversation('c1', 't1', 'old-p');
      h.run(
        `INSERT INTO project_settings (project_id, base_project_settings_json)
         VALUES ('old-p', '{"tmux":true}')`
      );
      h.run(`INSERT INTO project_remotes VALUES ('old-p', 'origin', 'git@example.com:a/b')`);
      h.run(
        `INSERT INTO search_index(item_type, item_id, project_id, task_id, title, keywords)
         VALUES ('task', 't1', 'old-p', NULL, 'Task t1', 'branch')`
      );
      h.run(
        `INSERT INTO automations (id, name, project_id, created_at, updated_at)
         VALUES ('a1', 'Nightly', 'old-p', 1, 1)`
      );
      const place = { projectId: 'old-p', taskId: 't1', conversationId: 'c1' };
      h.run(
        `INSERT INTO notifications (id, kind, group_key, title, body, payload, created_at)
         VALUES ('n1', 'k', 'g', 't', 'b', ?, 1)`,
        JSON.stringify({
          version: '1',
          target: { kind: 'task', ...place },
          source: { kind: 'conversation', ...place },
          sound: null,
        })
      );
      const columns = h.projectIdColumns();

      await h.service.attachHost(HOST);

      expect(h.errors).toEqual([]);
      expect(h.ids('projects')).toEqual(['host-p']);
      expect(h.row('projects', 'host-p')).toMatchObject({
        base_ref: 'main',
        repository_workspace_id: 'ws-shared',
        deleted_at: null,
      });
      expect(h.tablesContaining('old-p')).toEqual(['host_catalog_project_merges']);
      // A new column here needs a move in merge-project.ts and a seeded row above.
      expect(columns).toEqual([
        'automations.project_id',
        'conversations.project_id',
        'host_catalog_hidden_projects.project_id',
        'host_catalog_project_merges.new_project_id',
        'host_catalog_project_merges.old_project_id',
        'project_remotes.project_id',
        'project_settings.project_id',
        'search_index.project_id',
        'tasks.project_id',
        'terminals.project_id',
      ]);
      expect(h.row('automations', 'a1')).toMatchObject({ project_id: 'host-p', revision: 2 });
      expect(String(h.row('notifications', 'n1')?.payload).match(/host-p/g)).toHaveLength(2);
      expect(h.row('tasks', 't1')).toMatchObject({ project_id: 'host-p' });
      expect(h.row('terminals', 'x1')).toMatchObject({ project_id: 'host-p' });
      expect(h.row('conversations', 'c1')).toMatchObject({ project_id: 'host-p', task_id: 't1' });
      expect(
        h.sqlite.prepare('SELECT base_project_settings_json AS json FROM project_settings').get()
      ).toEqual({ json: '{"tmux":true}' });
      expect((await h.snapshot()).tasks['t1']).toMatchObject({ projectId: 'host-p' });
      expect(h.mementos.map((entry) => entry.key.key)).toEqual(['host-p']);
      expect(h.service.currentProjectId('old-p')).toBe('host-p');
    });

    it('only drops this computer’s registration of the sessions', async () => {
      h.addTask('t1', 'old-p');
      await h.service.attachHost(HOST);
      expect(h.calls).toEqual(['release-project:old-p']);
    });

    it('finishes moving view state later when the first attempt fails', async () => {
      h.host.viewStateFails = true;
      await h.service.attachHost(HOST);
      expect(h.mementos.map((entry) => entry.key.key)).toEqual(['old-p']);

      h.host.viewStateFails = false;
      await h.service.attachHost(HOST);
      expect(h.mementos.map((entry) => entry.key.key)).toEqual(['host-p']);
    });

    it('merges when the host’s project is already shown here', async () => {
      h.run(`DELETE FROM projects WHERE id = 'old-p'`);
      await h.service.attachHost(HOST);
      h.service.detachHost(HOST);
      h.run(`UPDATE projects SET repository_workspace_id = NULL WHERE id = 'host-p'`);
      h.addProject('old-p', 'ws-shared');
      h.addTask('t1', 'old-p');

      await h.service.attachHost(HOST);

      expect(h.errors).toEqual([]);
      expect(h.ids('projects')).toEqual(['host-p']);
      expect(h.row('tasks', 't1')).toMatchObject({ project_id: 'host-p' });
    });
  });

  describe('apply', () => {
    it('updates changed records and pokes the windows once', async () => {
      h.runtime.createProject(catalogProject('p1'));
      h.runtime.createTask(catalogTask('t1', 'p1'));
      await h.service.attachHost(HOST);
      const poked = vi.fn();
      const off = appDbPokes.tasks.subscription().subscribe(poked);

      h.runtime.updateTask({
        id: 't1',
        patch: { name: 'New', isPinned: true, archivedAt: CREATED_AT },
      });

      await eventually(() => expect(poked).toHaveBeenCalledTimes(1));
      expect(h.row('tasks', 't1')).toMatchObject({
        name: 'New',
        is_pinned: 1,
        archived_at: '2026-01-01T00:00:00.000Z',
      });
      off();
    });

    it('removes a deleted project but not its conversation mirror or pending deletion', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      h.addConversation('c1', 't1', 'p1');
      h.addConversation('c2', 't1', 'p1');
      createConversationRegistry(h.db).tombstone('c1', {
        version: '1',
        targetRecordId: 'c1',
        tombstonedAt: 1,
      });
      await h.service.attachHost(HOST);

      h.runtime.remove({ kind: 'project', id: 'p1' });

      await eventually(() => expect(h.calls).toEqual(['release-task:t1', 'release-project:p1']));
      expect(h.ids('projects')).toEqual([]);
      expect(h.ids('tasks')).toEqual([]);
      expect(h.row('conversations', 'c1')).toMatchObject({ project_id: null, task_id: null });
      expect(h.row('conversations', 'c1')?.deletion_tombstone).toContain('"tombstonedAt":1');
      expect(h.row('conversations', 'c2')).toMatchObject({ untracked_at: null });
      expect(h.row('workspaces', 'ws-p1')).toMatchObject({ untracked_at: null });
    });

    it('tracks a worktree again once a task uses it, and not after it is untracked later', async () => {
      const registry = createWorkspaceRegistry(h.db);
      h.runtime.createProject(catalogProject('p1'));
      h.runtime.createTask(catalogTask('t1', 'p1'));
      await h.service.attachHost(HOST);
      // Its host record was gone for a moment while nothing here used it.
      h.addWorkspace('ws-1');
      registry.untrack(['ws-1'], '2026-01-01T00:00:00.000Z');

      h.runtime.updateTask({ id: 't1', patch: { workspaceId: 'ws-1' } });
      await eventually(() => expect(h.row('tasks', 't1')).toMatchObject({ workspace_id: 'ws-1' }));
      expect(h.row('workspaces', 'ws-1')).toMatchObject({ untracked_at: null });

      registry.untrack(['ws-1'], '2026-01-02T00:00:00.000Z');
      h.runtime.updateTask({ id: 't1', patch: { name: 'New' } });
      await eventually(() => expect(h.row('tasks', 't1')).toMatchObject({ name: 'New' }));
      expect(h.row('workspaces', 'ws-1')?.untracked_at).not.toBeNull();
    });

    it('tells open windows about terminals and conversations, and stops no session', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      h.addConversation('c1', 't1', 'p1');
      await h.service.attachHost(HOST);
      const terminalEvents = vi.spyOn(terminalWireEvents, 'emit');
      const conversationEvents = vi.spyOn(conversationWireEvents, 'emit');
      const task = { projectId: 'p1', taskId: 't1' };
      const terminalName = () => h.row('terminals', 'x1')?.name;

      h.runtime.createTerminal({
        id: 'x1',
        ...task,
        name: 'sh',
        shellId: 'system',
        createdAt: CREATED_AT,
      });
      await eventually(() => expect(terminalName()).toBe('sh'));
      h.runtime.updateTerminal({ id: 'x1', patch: { name: 'build' } });
      await eventually(() => expect(terminalName()).toBe('build'));
      h.runtime.remove({ kind: 'terminal', id: 'x1' });
      await eventually(() => expect(terminalEvents).toHaveBeenCalledTimes(3));
      expect(terminalEvents.mock.calls).toEqual(Array.from({ length: 3 }, () => [undefined, task]));

      h.runtime.remove({ kind: 'conversation-link', id: 'c1' });
      await eventually(() =>
        expect(conversationEvents.mock.calls).toEqual([
          [undefined, { type: 'removed', conversationId: 'c1' }],
        ])
      );
      expect(h.calls).toEqual([]);
      terminalEvents.mockRestore();
      conversationEvents.mockRestore();
    });

    it('asks the host once about each deletion, and not about other changes', async () => {
      const batches = countBatches();
      h.addProject('p1');
      h.addTask('t1', 'p1');
      h.addTask('t2', 'p1');
      h.addTerminal('x1', 't1', 'p1');
      await h.service.attachHost(HOST);
      batches.length = 0;

      h.runtime.updateTask({ id: 't2', patch: { name: 'New' } });
      await eventually(() => expect(h.row('tasks', 't2')?.name).toBe('New'));
      expect(batches).toEqual([]);

      h.runtime.remove({ kind: 'task', id: 't1' });
      await eventually(() => expect(h.ids('tasks')).toEqual(['t2']));
      h.runtime.updateTask({ id: 't2', patch: { name: 'Newer' } });
      await eventually(() => expect(h.row('tasks', 't2')?.name).toBe('Newer'));
      expect(batches).toEqual([{ projects: ['p1'], tasks: ['t1'], terminals: ['x1'] }]);
      expect(h.ids('terminals')).toEqual([]);
    });

    it('removes nothing while the host cannot confirm a deletion', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      await h.service.attachHost(HOST);
      const importBatch = h.runtime.importBatch;
      h.runtime.importBatch = () => {
        throw new Error('connection lost');
      };

      h.runtime.remove({ kind: 'task', id: 't1' });
      h.runtime.updateProject({ id: 'p1', patch: { name: 'Renamed' } });
      await eventually(() => expect(h.row('projects', 'p1')?.name).toBe('Renamed'));
      expect(h.ids('tasks')).toEqual(['t1']);

      h.runtime.importBatch = importBatch;
      await h.service.attachHost(HOST);
      expect(h.ids('tasks')).toEqual([]);
    });

    it('applies other deletions when a project here has lost its repository', async () => {
      for (const id of ['broken', 'p1']) {
        h.addProject(id);
        h.addTask(`${id}-task`, id);
        h.addTerminal(`${id}-shell`, `${id}-task`, id);
        h.addConversation(`${id}-chat`, `${id}-task`, id);
      }
      await h.service.attachHost(HOST);
      const batches = countBatches();
      const children = () => [
        h.row('tasks', 'broken-task')?.project_id,
        h.row('terminals', 'broken-shell')?.task_id,
        h.row('conversations', 'broken-chat')?.task_id,
      ];
      const before = children();

      // The host lost `broken` without deleting it, and we cannot offer it without a repository.
      h.service.detachHost(HOST);
      h.run(`UPDATE projects SET repository_workspace_id = NULL WHERE id = 'broken'`);
      h.runtime.forget('broken');
      h.runtime.remove({ kind: 'task', id: 'p1-task' });
      await h.service.attachHost(HOST);

      expect(h.ids('tasks')).toEqual(['broken-task']);
      expect(h.ids('projects')).toEqual(['broken', 'p1']);
      expect(children()).toEqual(before);
      expect(batches).toEqual([{ projects: ['p1'], tasks: ['p1-task'], terminals: ['p1-shell'] }]);
      expect(h.errors).toEqual([]);
    });

    it('asks about children of a project the host still has, without offering the project', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      await h.service.attachHost(HOST);
      h.service.detachHost(HOST);
      h.run(`UPDATE projects SET repository_workspace_id = NULL WHERE id = 'p1'`);
      h.runtime.remove({ kind: 'task', id: 't1' });
      await h.service.attachHost(HOST);

      await eventually(() => expect(h.ids('tasks')).toEqual([]));
      expect(h.ids('projects')).toEqual(['p1']);
      expect(h.errors).toEqual([]);
    });

    it('shows a shared project again when the app stopped before the host deleted it', async () => {
      h.addProject('crashed');
      h.addTask('t1', 'crashed');
      for (const id of ['hidden', 'deleted']) h.addProject(id);
      await h.service.attachHost(HOST);
      await h.service.hideProject('hidden');
      h.run(`UPDATE projects SET deleted_at = ? WHERE id = 'crashed'`, new Date().toISOString());
      h.run(`UPDATE projects SET deleted_at = ? WHERE id = 'deleted'`, new Date().toISOString());
      h.service.detachHost(HOST);
      h.runtime.remove({ kind: 'project', id: 'deleted' });

      // Still running: the deletion may not have reached the host yet.
      await h.service.attachHost(HOST);
      expect(h.row('projects', 'crashed')?.deleted_at).not.toBeNull();

      await new Promise((resolve) => setTimeout(resolve, 5));
      h.restartApp();
      await h.service.attachHost(HOST);
      expect(h.row('projects', 'crashed')?.deleted_at).toBeNull();
      expect(h.ids('tasks')).toEqual(['t1']);
      expect(h.row('projects', 'hidden')?.deleted_at).not.toBeNull();
      expect(h.ids('projects')).toEqual(['crashed', 'hidden']);
    });

    it('does not apply the catalog again for a link whose conversation never arrives', async () => {
      h.addWorkspace('ws-p1');
      h.runtime.createProject(catalogProject('p1'));
      h.runtime.createTask(
        catalogTask('t1', 'p1', {
          conversationLinks: [link('never', 't1', 'p1'), link('late', 't1', 'p1')],
        })
      );
      await h.service.attachHost(HOST);
      // Any apply would put the host's name back.
      h.run(`UPDATE tasks SET name = 'untouched' WHERE id = 't1'`);

      h.addConversation('unrelated');
      appDbPokes.conversations.poke({});
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.row('tasks', 't1')?.name).toBe('untouched');

      h.addConversation('late');
      appDbPokes.conversations.poke({});
      await eventually(() => expect(h.row('conversations', 'late')?.task_id).toBe('t1'));
    });

    it('never touches local projects', async () => {
      h.addProject('local-p', 'ws-local', null);
      h.addTask('local-t', 'local-p');
      const rows = () => [h.row('projects', 'local-p'), h.row('tasks', 'local-t')];
      const before = rows();
      h.runtime.createProject(catalogProject('p1'));

      await h.service.attachHost(LOCAL_HOST_REF);
      await h.service.attachHost(HOST);
      expect(Object.keys((await h.snapshot()).projects)).toEqual(['p1']);
      h.runtime.remove({ kind: 'project', id: 'p1' });

      await eventually(() => expect(h.ids('projects')).toEqual(['local-p']));
      expect(rows()).toEqual(before);
    });

    it('does nothing for a host without the catalog', async () => {
      h.host.agreedMinor = 0;
      h.addProject('p1');
      h.runtime.createProject(catalogProject('p2'));
      await h.service.attachHost(HOST);
      expect(h.ids('projects')).toEqual(['p1']);
      expect(Object.keys((await h.snapshot()).projects)).toEqual(['p2']);
    });

    it('keeps a task’s worktree until the host learns of it', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      await h.service.attachHost(HOST);
      h.run(`UPDATE tasks SET workspace_id = 'ws-t1' WHERE id = 't1'`);

      h.runtime.updateTask({ id: 't1', patch: { name: 'Renamed' } });

      await eventually(() => expect(h.row('tasks', 't1')).toMatchObject({ name: 'Renamed' }));
      expect(h.row('tasks', 't1')).toMatchObject({ workspace_id: 'ws-t1' });
    });

    it('keeps our task when two computers adopted the same automation run', async () => {
      h.addProject('p1');
      h.addTask('mine', 'p1');
      h.run(`UPDATE tasks SET automation_run_id = 'run-1' WHERE id = 'mine'`);
      await h.service.attachHost(HOST);

      h.runtime.createTask(catalogTask('theirs', 'p1', { automationRunId: 'run-1' }));
      h.runtime.createTask(catalogTask('t2', 'p1'));

      await eventually(() => expect(h.ids('tasks')).toEqual(['mine', 't2']));
      expect(h.errors).toEqual([]);
    });
  });

  describe('arrival order', () => {
    beforeEach(() => {
      h.runtime.createProject(catalogProject('p1'));
      h.runtime.createTask(
        catalogTask('t1', 'p1', { conversationLinks: [link('c1', 't1', 'p1')] })
      );
    });

    it('links a conversation mirrored before its task', async () => {
      h.addConversation('c1');
      await h.service.attachHost(HOST);
      expect(h.row('conversations', 'c1')).toMatchObject({ task_id: 't1', project_id: 'p1' });
    });

    it('links a conversation mirrored after its task', async () => {
      await h.service.attachHost(HOST);
      expect(h.ids('tasks')).toEqual(['t1']);

      h.addConversation('c1');
      appDbPokes.conversations.poke({});

      await eventually(() =>
        expect(h.row('conversations', 'c1')).toMatchObject({ task_id: 't1', project_id: 'p1' })
      );
    });

    it('lists a project again once its repository is mirrored', async () => {
      await h.service.attachHost(HOST);
      const poked = vi.fn();
      const off = appDbPokes.projects.subscription().subscribe(poked);

      h.addWorkspace('ws-p1');
      appDbPokes.workspaces.poke({});

      await eventually(() => expect(poked).toHaveBeenCalledTimes(1));
      off();
    });
  });

  describe('hidden projects', () => {
    it('stay hidden through snapshots and connections, and come back whole', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      h.run(`INSERT INTO project_settings (project_id) VALUES ('p1')`);
      await h.service.attachHost(HOST);

      expect((await h.service.hideProject('p1')).success).toBe(true);
      h.runtime.updateProject({ id: 'p1', patch: { name: 'Renamed' } });
      await eventually(() => expect(h.row('projects', 'p1')?.name).toBe('Renamed'));
      await h.service.attachHost(HOST);

      expect(h.row('projects', 'p1')?.deleted_at).not.toBeNull();
      expect(h.service.isHidden('p1')).toBe(true);
      expect(h.service.listHiddenProjects(HOST)).toEqual([{ projectId: 'p1', name: 'Renamed' }]);
      expect((await h.snapshot()).projects['p1']).toBeDefined();

      expect((await h.service.unhideProject('p1')).success).toBe(true);
      expect(h.row('projects', 'p1')?.deleted_at).toBeNull();
      expect(h.ids('tasks')).toEqual(['t1']);
      expect(h.sqlite.prepare('SELECT project_id FROM project_settings').all()).toHaveLength(1);
      expect(h.service.isHidden('p1')).toBe(false);
      expect(h.calls).toEqual(['release-project:p1']);
    });

    it('survive a replaced host', async () => {
      h.addProject('p1');
      await h.service.attachHost(HOST);
      await h.service.hideProject('p1');
      await h.replaceHost();
      await h.service.attachHost(HOST);

      expect(h.errors).toEqual([]);
      expect(h.service.isHidden('p1')).toBe(true);
      expect(h.row('projects', 'p1')?.deleted_at).not.toBeNull();
      expect((await h.snapshot()).projects['p1']).toBeDefined();
    });

    it('stay hidden when their id is merged', async () => {
      h.addProject('old-p', 'ws-shared');
      await h.service.hideProject('old-p');
      h.runtime.createProject(catalogProject('host-p', 'ws-shared'));
      await h.service.attachHost(HOST);

      expect(h.errors).toEqual([]);
      expect(h.ids('projects')).toEqual(['host-p']);
      expect(h.service.isHidden('host-p')).toBe(true);
      expect(h.row('projects', 'host-p')?.deleted_at).not.toBeNull();
    });

    it('refuse a local or unknown project', async () => {
      h.addProject('local-p', 'ws-local', null);
      expect(await h.service.hideProject('local-p')).toMatchObject({
        success: false,
        error: { type: 'not-remote' },
      });
      expect(await h.service.hideProject('nope')).toMatchObject({
        success: false,
        error: { type: 'project-not-found' },
      });
      expect(h.row('projects', 'local-p')?.deleted_at).toBeNull();
    });
  });

  describe('gateway', () => {
    it('reports who owns each host’s records', async () => {
      const { gateway } = h.service;
      expect(await gateway.modeFor(LOCAL_HOST_REF)).toBe('local');
      expect(await gateway.modeFor(HOST)).toBe('shared');
      h.host.agreedMinor = 0;
      expect(await gateway.modeFor(HOST)).toBe('unsupported');
      h.host.agreedMinor = undefined;
      expect(await gateway.modeFor(HOST)).toBe('unsupported');
      h.host.agreedMinor = 1;
      await h.service.attachHost(HOST);
      h.host.agreedMinor = undefined;
      expect(await gateway.modeFor(HOST)).toBe('unreachable');
      expect(await gateway.createProject(HOST, catalogProject('p1'))).toMatchObject({
        error: { type: 'host-unreachable' },
      });
      expect((await h.snapshot()).projects).toEqual({});
    });

    it('leaves a create to its caller, whose plain insert is neither doubled nor removed', async () => {
      h.addProject('p1');
      await h.service.attachHost(HOST);
      expect((await h.service.gateway.createTask(HOST, catalogTask('t1', 'p1'))).success).toBe(
        true
      );
      h.runtime.createTask(catalogTask('t2', 'p1'));
      await eventually(() => expect(h.ids('tasks')).toEqual(['t2']));

      h.addTask('t1', 'p1');
      h.runtime.createTask(catalogTask('t3', 'p1'));

      await eventually(() => expect(h.ids('tasks')).toEqual(['t1', 't2', 't3']));
      expect(h.errors).toEqual([]);
    });

    it('removes a record created here as soon as another computer deletes it', async () => {
      h.addProject('p1');
      await h.service.attachHost(HOST);
      await h.service.gateway.createTask(HOST, catalogTask('t1', 'p1'));
      h.addTask('t1', 'p1');
      h.runtime.createTask(catalogTask('t2', 'p1'));
      await eventually(() => expect(h.ids('tasks')).toEqual(['t1', 't2']));

      h.runtime.remove({ kind: 'task', id: 't1' });

      await eventually(() => expect(h.ids('tasks')).toEqual(['t2']));
      expect(h.calls).toEqual(['release-task:t1']);
    });

    it('mirrors a create whose caller never wrote its row', async () => {
      h.addProject('p1');
      await h.service.attachHost(HOST);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await h.service.gateway.createTask(HOST, catalogTask('t1', 'p1'));
      expect(h.ids('tasks')).toEqual([]);
      vi.advanceTimersByTime(CREATE_HOLD_MS);
      vi.useRealTimers();

      await eventually(() => expect(h.ids('tasks')).toEqual(['t1']));
    });

    it('leaves a removal to its caller until it finishes or times out', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      h.addConversation('c1', 't1', 'p1');
      await h.service.attachHost(HOST);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect((await h.service.gateway.remove(HOST, { kind: 'task', id: 't1' })).success).toBe(true);
      vi.advanceTimersByTime(REMOVE_HOLD_MS - 1);
      h.runtime.createTask(catalogTask('t2', 'p1'));
      vi.useRealTimers();
      await eventually(() => expect(h.ids('tasks')).toEqual(['t1', 't2']));
      expect(h.row('conversations', 'c1')).toMatchObject({ task_id: 't1' });
      expect(h.calls).toEqual([]);
    });

    it('removes the row when the caller never does', async () => {
      h.addProject('p1');
      h.addTask('t1', 'p1');
      await h.service.attachHost(HOST);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await h.service.gateway.remove(HOST, { kind: 'task', id: 't1' });
      vi.advanceTimersByTime(REMOVE_HOLD_MS);
      vi.useRealTimers();
      await eventually(() => expect(h.ids('tasks')).toEqual([]));
    });

    it('waits for the import before changing a record the host may not have', async () => {
      h.addProject('p1');
      const pending = h.service.gateway.createTask(HOST, catalogTask('t1', 'p1'));
      await h.service.attachHost(HOST);
      expect(await pending).toMatchObject({ success: true, data: { id: 't1' } });
    });

    it('passes a host refusal through', async () => {
      h.addProject('p1');
      await h.service.attachHost(HOST);
      h.runtime.remove({ kind: 'project', id: 'p1' });
      expect(await h.service.gateway.createTask(HOST, catalogTask('t1', 'p1'))).toMatchObject({
        error: { type: 'already-deleted', kind: 'project', id: 'p1' },
      });
    });
  });
});

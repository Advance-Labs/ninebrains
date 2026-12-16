import { hostRef } from '@emdash/core/primitives/host/api';
import { createInMemoryCatalogGateway } from '@core/features/host-catalog/api/node/in-memory-catalog-gateway';
import { createSharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import type { openFixture } from './db';

type Fixture = Awaited<ReturnType<typeof openFixture>>;

/**
 * A host other computers also use: SSH connection `zephyr` with the project `project-1` on it,
 * known to both this desktop and the host's catalog.
 */
export async function seedSharedHost(fixture: Fixture) {
  const host = hostRef('remote', 'zephyr');
  fixture.sqlite.exec(`
    INSERT INTO ssh_connections (id, name, host, port, username, auth_type)
      VALUES ('zephyr', 'Zephyr', 'zephyr.test', 22, 'user', 'agent');
    INSERT INTO workspaces (id, type, kind, location, ssh_connection_id, path)
      VALUES ('repo-1', 'project-ssh', 'repository', 'remote', 'zephyr', '/repo');
    INSERT INTO projects (id, name, repository_workspace_id)
      VALUES ('project-1', 'Project', 'repo-1');
  `);
  const gateway = createInMemoryCatalogGateway();
  await gateway.createProject(host, {
    id: 'project-1',
    createdAt: 1,
    repositoryWorkspaceId: 'repo-1',
    name: 'Project',
  });

  return {
    host,
    gateway,
    catalogs: createSharedCatalogResolver({ db: fixture.db, gateway }),
    /** A task both sides know, as if it had been synced. */
    async seedTask(id = 'task-1', workspaceId: string | null = null) {
      fixture.sqlite
        .prepare(
          `INSERT INTO tasks (id, project_id, name, status, workspace_id)
           VALUES (?, 'project-1', 'Task', 'in_progress', ?)`
        )
        .run(id, workspaceId);
      const created = await gateway.createTask(host, {
        id,
        createdAt: 1,
        projectId: 'project-1',
        name: 'Task',
        status: 'in_progress',
        statusChangedAt: 1,
        isPinned: false,
        archivedAt: null,
        linkedIssue: null,
        workspaceId,
        type: 'task',
        automationRunId: null,
        conversationLinks: [],
      });
      if (!created.success) throw new Error(created.error.type);
    },
    /** A worktree the host created. `owned` marks this desktop as the one that asked for it. */
    seedWorktree(id: string, options: { owned: boolean }) {
      fixture.sqlite
        .prepare(
          `INSERT INTO workspaces
             (id, type, kind, location, ssh_connection_id, path, parent_id, observed_status,
              last_create_outcome, config)
           VALUES (?, 'project-ssh', 'worktree', 'remote', 'zephyr', ?, 'repo-1', 'present', ?, ?)`
        )
        .run(
          id,
          `/worktrees/${id}`,
          JSON.stringify({ version: '1', status: 'succeeded', at: 1 }),
          options.owned
            ? JSON.stringify({
                version: '2',
                git: {
                  kind: 'create-branch',
                  branchName: id,
                  fromBranch: { type: 'local', branch: 'main' },
                },
                workspace: { kind: 'new-worktree' },
              })
            : null
        );
    },
  };
}

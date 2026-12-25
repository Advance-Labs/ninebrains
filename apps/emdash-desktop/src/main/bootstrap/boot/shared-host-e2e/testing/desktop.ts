import net from 'node:net';
import { isLocalHostRef, hostRef } from '@emdash/core/primitives/host/api';
import type { SessionViewer } from '@emdash/core/primitives/session-control/api';
import {
  runtimeResolveErrorAsError,
  type RuntimeBroker,
} from '@emdash/core/services/runtime-broker/api';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { peek } from '@emdash/wire/state';
import type { Database } from 'better-sqlite3';
import type { ConnectConfig } from 'ssh2';
import { loadActiveAgentStatusConversationIds } from '@core/features/conversations/node/load-active-agent-status-conversation-ids';
import { createConversationDeletionSweepKind } from '@core/features/conversations/node/sweep/conversation-deletion-sweep';
import { ConversationBackfillService } from '@core/features/conversations/node/sync/conversation-backfill';
import { ConversationSyncService } from '@core/features/conversations/node/sync/conversation-sync-service';
import { TuiConversationProvider } from '@core/features/conversations/node/tui-conversation-provider';
import { createConversationsWireController } from '@core/features/conversations/node/wire-controller';
import { HostCatalogService } from '@core/features/host-catalog/node/host-catalog-service';
import { loadStoredGitSettings } from '@core/features/projects/api/node/settings/effective-settings';
import { createSharedCatalogResolver } from '@core/features/projects/api/node/shared-catalog';
import { createProject } from '@core/features/projects/node/operations/create-project';
import { deleteProject } from '@core/features/projects/node/operations/deleteProject';
import {
  getProjectById,
  getProjectByPath,
} from '@core/features/projects/node/operations/getProjects';
import { createProjectAttachmentAdapter } from '@core/features/projects/node/project-attachment-adapter';
import { createProjectAttachmentManager } from '@core/features/projects/node/project-attachment-manager';
import { TaskService } from '@core/features/tasks/api/node/task-service';
import type { TaskSessionCleanup } from '@core/features/tasks/api/node/task-session-cleanup';
import { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import { WorkspaceLinkPublisher } from '@core/features/tasks/node/workspace-link-publisher';
import { createTerminalsWireController } from '@core/features/terminals/node/wire-controller';
import {
  createWorkspaceLifecycleParticipants,
  deactivateWorkspaceParticipants,
} from '@core/features/workspaces/api/node/lifecycle-participants';
import { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import { createWorkspaceDeletionSweepKind } from '@core/features/workspaces/node/sweep/workspace-deletion-sweep';
import { WorkspaceRegistryBackfillService } from '@core/features/workspaces/node/sync/workspace-registry-backfill';
import { WorkspaceRegistrySyncService } from '@core/features/workspaces/node/sync/workspace-registry-sync-service';
import { createWorkspaceIdentityService } from '@core/features/workspaces/node/workspace-identity-source';
import { appSettingsContributions } from '@core/manifests/node/settings-contributions';
import type { AppDb } from '@core/services/app-db/node/db';
import { sshConnections } from '@core/services/app-db/node/schema';
import { HostRuntimeConnection } from '@core/services/hosts/node/host-runtime-connection';
import { createHosts } from '@core/services/hosts/node/hosts';
import { ReconcileSweepService } from '@core/services/reconcile-sweep/node/reconcile-sweep-service';
import {
  createReconcileSweepTriggers,
  installReconcileSweepTriggers,
} from '@core/services/reconcile-sweep/node/reconcile-sweep-triggers';
import { createAppSettingsService } from '@core/services/settings/node';
import { createHostReachabilityProbe } from '@core/services/ssh/node/host-reachability';
import { SshConnectionManager } from '@core/services/ssh/node/lifecycle/ssh-connection-manager';
import { acceptAnyHostKey } from '@core/services/ssh/node/testing/accept-any-host-key';
import { TuiAgentStatusBridge } from '@main/core/agent-status/tui-agent-status-bridge';
import { GitRepositoryFetchService } from '@main/core/git/repository/fetch-service';
import { GitRepositoryService } from '@main/core/git/repository/service';
import { ensureAbsoluteDir } from '@main/core/runtime/files-helpers';
import {
  createSessionClientsResolver,
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  resolveLifecycleSessionTargets,
  type SessionCleanupDependencies,
} from '@main/core/runtime/operations/session-cleanup';
import { withCompensation } from '@main/core/utils/compensation';
import { setAppDb } from '@main/db/instance';
import { createDesktopHostAvailability } from '@main/gateway/host-availability';
import { createDesktopRuntimeBroker } from '@main/gateway/runtime-broker';
import { HostAttachmentRegistry } from '@main/host/host-attachment-registry';

const unused = async () => {};
const noLocalWorkers = (): never => {
  throw new Error('This desktop has no local workers');
};
const viewState = {
  deleteBySubject: async () => ok(),
  deleteOrphans: async () => ok(),
  listBySubject: async () => ok([]),
};

/**
 * Records every procedure this computer calls on the host from now on. Each desktop has its own
 * copy of the class, so this never records the other one.
 */
function recordHostCalls(onCall: (procedure: string) => void): string[] {
  const calls: string[] = [];
  const recorded = new WeakSet<HostRuntimeConnection>();
  const { establish } = HostRuntimeConnection.prototype;
  HostRuntimeConnection.prototype.establish = function (...args) {
    if (!recorded.has(this)) {
      recorded.add(this);
      const { call } = this.connection;
      this.connection.call = (procedure, input, options) => {
        calls.push(procedure);
        onCall(procedure);
        return call(procedure, input, options);
      };
    }
    return establish.apply(this, args);
  };
  return calls;
}

export type Desktop = Awaited<ReturnType<typeof openDesktop>>;

/**
 * One computer: its own database, viewer id and SSH connection, put together the way
 * `bootServices` does it. Left out: the local workers, the window and integrations, so the local
 * host and view state are stubs.
 */
export async function openDesktop(options: {
  name: string;
  connectConfig: ConnectConfig;
  database: { db: AppDb; sqlite: Database; close(): void };
  tmux?: boolean;
}) {
  const { name, connectConfig, database, tmux = true } = options;
  const connectionId = `ssh-${name}`;
  const host = hostRef('remote', connectionId);
  const viewer: SessionViewer = { viewerId: `viewer-${name}`, label: name };
  const { db, sqlite } = database;
  sqlite.pragma('foreign_keys = ON');
  await db
    .insert(sshConnections)
    .values({ id: connectionId, name: 'Zed', host: 'test', username: 'tester' });

  const appScope = createScope({ label: `desktop:${name}` });
  const problems: string[] = [];
  let socket: net.Socket | undefined;
  let unanswered: string | undefined;
  const hostCalls = recordHostCalls((procedure) => {
    if (procedure !== unanswered) return;
    unanswered = undefined;
    socket?.pause();
  });
  const onError = (context: string, error: unknown) => {
    problems.push(`${context}: ${describe(error)}`);
  };
  const logger = {
    debug: () => {},
    info: () => {},
    warn: (message: string, details?: Record<string, unknown>) => onError(message, details),
    error: (message: string, details?: Record<string, unknown>) => onError(message, details),
  } as never;
  const telemetry = { capture: () => {} } as never;
  const getMementosRuntimeClient = async () => viewState as never;
  const appSettings = createAppSettingsService({ db, contributions: appSettingsContributions });
  await appSettings.initialize();
  await appSettings.update('project', {
    ...(await appSettings.get('project')),
    tmuxByDefault: tmux,
  });

  const manager = new SshConnectionManager({ hostKeys: acceptAnyHostKey });
  const network = { online: true };
  const resolve = async () => {
    if (!network.online) throw new Error('This computer is offline');
    socket = net.connect(connectConfig.port ?? 22, connectConfig.host);
    return { config: { ...connectConfig, sock: socket }, cleanup() {}, debugLogs: [] };
  };
  const hosts = createHosts({
    scope: appScope,
    ssh: {
      manager,
      control: {
        readIntent: async () => true,
        writeIntent: unused,
        establish: (id, signal) => manager.createConnection(id, resolve, { signal }),
        reset: (id) => manager.resetConnection(id),
        probe: async (id, signal) => {
          const proxy = manager.getProxy(id);
          if (!proxy) throw new Error('SSH is disconnected');
          await proxy.execScript('true', { signal, timeoutMs: 5_000 });
        },
      },
    },
    machineEvents: { on: () => () => {} },
    client: { id: viewer.viewerId, appVersion: '9.9.9' },
    logger: { warn: onError },
  });
  const runtimes: RuntimeBroker = createDesktopRuntimeBroker({} as never, hosts);
  const availability = createDesktopHostAvailability({
    scope: appScope,
    hosts,
    runtimes,
    localReady: unused,
  });

  const workspaceIdentity = createWorkspaceIdentityService({ db });
  const workspacePlacement = new WorkspacePlacementResolver({
    broker: runtimes,
    getSettings: () => appSettings,
    findProjectByPath: (target, projectPath) => getProjectByPath(db, target, projectPath),
    getStoredProjectWorktreeRoot: async (projectId) =>
      (await loadStoredGitSettings(db, projectId)).worktreeRoot,
  });
  const lifecycleParticipants = createWorkspaceLifecycleParticipants({
    acquireFileSearchRoot: () => {},
    releaseFileSearchRoot: () => {},
    stopPreviewServers: () => {},
  });
  const hostCatalog = new HostCatalogService({
    db,
    hosts,
    scope: appScope,
    sessions: {
      releaseTask: (taskId) => taskSessions.teardownTask(taskId, 'detach'),
      releaseProject: (projectId) => taskSessions.teardownAllForProject(projectId, 'detach'),
    },
    getProject: (projectId) => getProjectById(db, projectId),
    getViewStateClient: getMementosRuntimeClient,
    onError,
  });
  const catalogs = createSharedCatalogResolver({ db, gateway: hostCatalog.gateway });
  const workspaceLinks = new WorkspaceLinkPublisher({ db, catalogs });
  appScope.add(workspaceLinks.start());
  const taskSessions = new TaskSessionManager({
    db,
    catalogs,
    runtimes,
    workspaceIdentity,
    deactivateWorkspaceParticipants: (identity) =>
      deactivateWorkspaceParticipants(lifecycleParticipants, identity),
  });
  const projects = createProjectAttachmentManager({
    scope: appScope,
    availability,
    adapter: createProjectAttachmentAdapter({
      db,
      catalogs,
      taskSessions,
      createGitRepository: (client, repository, resolveEffectiveSettings) =>
        new GitRepositoryService(client, repository, resolveEffectiveSettings),
      createGitRepositoryFetch: (client, repository, getBaseRemote) =>
        new GitRepositoryFetchService(client, repository, getBaseRemote),
      ensureAbsoluteDir: (client, rootPath, absolutePath, ensureOptions) =>
        ensureAbsoluteDir(async () => client, rootPath, absolutePath, ensureOptions),
      runtimes,
      getProjectDefaults: async () => {
        const project = await appSettings.get('project');
        return {
          tmuxByDefault: project.tmuxByDefault,
          tmuxHistoryLimit: project.tmuxHistoryLimit,
        };
      },
      migrateAppWorktreeRoot: unused,
    }),
  });
  const sessionLaunchContexts = new TaskSessionLaunchContextResolver({
    db,
    projects,
    runtimes,
    workspaceIdentity,
  });
  const sessionClientsFor = createSessionClientsResolver({
    catalogs,
    runtimes,
    local: {
      get acp() {
        return noLocalWorkers();
      },
      get terminals() {
        return noLocalWorkers();
      },
      get tuiAgents() {
        return noLocalWorkers();
      },
    },
  });
  const cleanupDependencies: SessionCleanupDependencies = {
    getAcpRuntimeClient: async (target) => (await sessionClientsFor(target)).acp,
    getProjectTerminals: (projectId) => {
      const attached = projects.requireAttached(projectId);
      return attached.success ? attached.data.terminals : undefined;
    },
    getTerminalsRuntimeClient: async (target) => (await sessionClientsFor(target)).terminals,
    getTuiAgentsRuntimeClient: async (target) => (await sessionClientsFor(target)).tuiAgents,
  };
  const sessionCleanup: TaskSessionCleanup = {
    resolve: (database, scope, context) =>
      resolveLifecycleSessionTargets(cleanupDependencies, database, scope, context),
    killAcp: (database, scope, targets) =>
      killLifecycleAcpSessions(cleanupDependencies, database, scope, targets),
    killTerminals: (database, scope, context, targets) =>
      killLifecycleTerminalSessions(cleanupDependencies, database, scope, context, targets),
  };
  const tasks = new TaskService({
    db,
    catalogs,
    workspaceLinks,
    projects,
    sessions: taskSessions,
    workspacePlacement,
    runtimes,
    lifecycleParticipants,
    sessionLaunchContexts,
    createConversationProvider: (provider) =>
      new TuiConversationProvider(provider, {
        db,
        getProviderConfig: async () => undefined,
        getTaskSettings: () => appSettings.get('tasks'),
        getTerminalColorEnv: async () => ({}),
        resolveSessionGitCredentials: async () => undefined,
        getProjectRemoteUrls: async () => [],
      }),
    workspaceIdentity,
    creations: new WorkspaceCreations(),
    deletion: {
      db,
      catalogs,
      runtimes,
      sessionCleanup,
      getMementosRuntimeClient,
      telemetry,
      evictFileSearchRoot: () => {},
    },
  });

  const registrySync = new WorkspaceRegistrySyncService({ db, runtimes, scope: appScope, onError });
  const registryBackfill = new WorkspaceRegistryBackfillService({ db, runtimes, onError });
  const conversationSync = new ConversationSyncService({ db, runtimes, scope: appScope, onError });
  const conversationBackfill = new ConversationBackfillService({ db, runtimes, onError });
  const reconcileSweep = new ReconcileSweepService({ scope: appScope, onError });
  reconcileSweep.registerKind(createWorkspaceDeletionSweepKind({ db, runtimes }));
  reconcileSweep.registerKind(createConversationDeletionSweepKind({ db, runtimes }));
  const attachments = new HostAttachmentRegistry({ scope: appScope, hosts, logger });
  attachments.register({
    label: 'conversation-sync',
    async attach(target) {
      if (isLocalHostRef(target)) return;
      await conversationBackfill.backfillHost(target);
      await conversationSync.attachHost(target);
    },
    detach: (target) => conversationSync.detachHost(target),
  });
  attachments.register({
    label: 'workspace-registry-sync',
    async attach(target) {
      if (isLocalHostRef(target)) return;
      const backfill = await registryBackfill.backfillHost(target);
      if (backfill.status !== 'complete') return;
      await registrySync.attachHost(target);
      reconcileSweep.attachHost(target);
      await hostCatalog.attachHost(target);
    },
    detach(target) {
      hostCatalog.detachHost(target);
      registrySync.detachHost(target);
      reconcileSweep.detachHost(target);
    },
  });
  // The service behind the bridge reads the database the app opened.
  setAppDb(database as never);
  const agentStatus = new TuiAgentStatusBridge();
  agentStatus.initialize({
    runtimes,
    onLocalWorkerStateChanged: () => () => {},
    loadActiveConversationIds: (target) => loadActiveAgentStatusConversationIds(db, target, 'pty'),
  });
  attachments.register({
    label: 'tui-agent-status',
    attach: (target) => (isLocalHostRef(target) ? undefined : agentStatus.attachHost(target)),
    detach: (target) => agentStatus.detachHost(target),
  });
  const triggers = createReconcileSweepTriggers();
  installReconcileSweepTriggers(triggers);
  appScope.add(triggers.subscribe((target) => void reconcileSweep.sweepHost(target)));

  const hostIsReachable = createHostReachabilityProbe(manager);
  const terminals = createTerminalsWireController({
    db,
    catalogs,
    projects,
    runtimes,
    sessionLaunchContexts,
    settings: appSettings,
    logger,
    telemetry,
    terminalShell: { getColorEnv: async () => ({}) },
    workspaceIdentity,
    resolveSessionGitCredentials: async () => undefined,
  } as never);
  const conversations = createConversationsWireController({
    db,
    catalogs,
    logger,
    projects,
    sessionLaunchContexts,
    runtimes,
    taskSessions,
    telemetry,
    withCompensation,
    workspaceIdentity,
    hostIsReachable,
  });

  hosts.lease(connectionId, appScope);

  const rows = (statement: string, ...values: unknown[]) =>
    sqlite.prepare(statement).all(...values) as Record<string, unknown>[];

  return {
    name,
    viewer,
    host,
    connectionId,
    db,
    sqlite,
    hosts,
    runtimes,
    catalogs,
    hostCatalog,
    tasks,
    taskSessions,
    projects,
    terminals,
    conversations,
    reconcileSweep,
    problems,
    hostCalls,
    rows,
    row: (table: string, id: string) => rows(`SELECT * FROM ${table} WHERE id = ?`, id)[0],
    ids: (table: 'projects' | 'tasks' | 'terminals' | 'conversations' | 'workspaces') => {
      const live = table === 'projects' || table === 'tasks' ? 'WHERE deleted_at IS NULL' : '';
      return rows(`SELECT id FROM ${table} ${live} ORDER BY id`).map(({ id }) => id);
    },
    availability: () => hosts.availability(connectionId),
    ready: () => peek(hosts.availability(connectionId)).kind === 'ready',
    agreedMinor: () => hosts.get(host)?.runtime.agreedMinor(),
    async client() {
      const runtime = await runtimes.client(host);
      if (!runtime.success) throw runtimeResolveErrorAsError(runtime.error);
      return runtime.data;
    },
    /** What the host's catalog holds right now. */
    async catalog() {
      const service = hosts.get(host);
      if (!service) throw new Error(`${connectionId} is not managed`);
      return (await service.runtime.client({ waitForReady: false })).client.catalog;
    },
    addProject: (projectId: string, path: string) =>
      createProject(
        { db, catalogs, hostCatalog, runtimes },
        { type: 'ssh', id: projectId, name: projectId, path, connectionId }
      ),
    /** Opens the project the way a window does. */
    async openProject(projectId: string): Promise<void> {
      const state = projects.track(projectId, appScope);
      const deadline = Date.now() + 30_000;
      while (!projects.requireAttached(projectId).success) {
        if (Date.now() > deadline) {
          throw new Error(`${name} could not open ${projectId}: ${JSON.stringify(peek(state))}`);
        }
        await new Promise((done) => setTimeout(done, 25));
      }
    },
    deleteProject: (projectId: string) =>
      deleteProject(
        {
          db,
          catalogs,
          runtimes,
          automations: { removeProjectDeployments: unused } as never,
          getMementosRuntimeClient,
          logger,
          projects,
          pullRequests: { deleteProjectData: unused },
          sessionCleanup,
          telemetry,
        },
        projectId
      ),
    /** Cuts this computer off, as when it leaves the network. */
    async disconnect(): Promise<void> {
      network.online = false;
      manager.getProxy(connectionId)?.client.destroy();
    },
    /** From the next call of `procedure` on, the host still gets everything but is not heard. */
    stopHearingAt(procedure: string): void {
      unanswered = procedure;
    },
    reconnect(): void {
      network.online = true;
      hosts.wake('online');
    },
    async close(): Promise<void> {
      await projects.release();
      await appScope.dispose();
      await manager.disconnectAll();
      database.close();
    },
  };
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  return typeof error === 'string' ? error : JSON.stringify(error);
}

import {
  hostRef,
  isLocalHostRef,
  LOCAL_HOST_REF,
  type HostRef,
} from '@emdash/core/primitives/host/api';
import { integrationPluginRegistry } from '@emdash/plugins/integrations';
import { err, ok, secret } from '@emdash/shared';
import { runWithTimeout } from '@emdash/shared/scheduling';
import { peek } from '@emdash/wire/state';
import { app } from 'electron';
import { providerTokenRegistry } from '@core/features/account/api/node/provider-token-registry';
import { AccountAuthServerClient } from '@core/features/account/node/services/account-auth-server-client';
import { AccountOAuthClient } from '@core/features/account/node/services/account-oauth-client';
import type { AccountKVSchema } from '@core/features/account/node/services/account-session-store';
import { AccountCredentialStore } from '@core/features/account/node/services/credential-store';
import { createEmdashAccountService } from '@core/features/account/node/services/emdash-account-service';
import { ProviderTokenDispatcher } from '@core/features/account/node/services/provider-token-dispatcher';
import { getPluginMetadata } from '@core/features/agents/api/node/plugin-registry';
import { AutomationsService } from '@core/features/automations/api/node/automations-service';
import { buildAutomationDeployment } from '@core/features/automations/node/deployment-builder';
import { createConversation } from '@core/features/conversations/node/createConversation';
import { launchTuiConversation } from '@core/features/conversations/node/launch-tui-conversation';
import { createConversationDeletionSweepKind } from '@core/features/conversations/node/sweep/conversation-deletion-sweep';
import { ConversationBackfillService } from '@core/features/conversations/node/sync/conversation-backfill';
import { ConversationSyncService } from '@core/features/conversations/node/sync/conversation-sync-service';
import { TuiConversationProvider } from '@core/features/conversations/node/tui-conversation-provider';
import { longHeldLeases } from '@core/features/gates/node/capabilities/command-slots';
import {
  createGitCredentialsService,
  type GitCredentialsService,
} from '@core/features/github/api/node/services/git-credentials-service';
import { GitHubApiAuthService } from '@core/features/github/api/node/services/github-api-auth-service';
import { githubRepositoryResolver } from '@core/features/github/api/node/services/github-repository-resolver';
import { createProjectGitHubAccountResolver } from '@core/features/github/api/node/services/project-github-account-resolver';
import { GitHubAccountService } from '@core/features/github/node/accounts/github-account-service';
import { GitHubCliAccountImportService } from '@core/features/github/node/accounts/github-cli-account-import';
import { GitHubLegacyTokenImportStep } from '@core/features/github/node/accounts/github-legacy-token-import-step';
import { githubEvents } from '@core/features/github/node/event-host';
import {
  GIT_CREDENTIAL_CHANNELS_SECRET_KEY,
  GitCredentialServer,
} from '@core/features/github/node/services/git-credential-server';
import {
  defaultGitHubDeviceAuthFactory,
  GitHubDeviceFlowService,
} from '@core/features/github/node/services/github-device-flow-service';
import { githubIdentityClient } from '@core/features/github/node/services/github-identity-client';
import { LegacyGitHubTokenMigrationStore } from '@core/features/github/node/services/legacy-github-token-migration-store';
import { clearOctokitCache } from '@core/features/github/node/services/octokit-cache';
import { createGitHubRepositoryService } from '@core/features/github/node/services/repo-service';
import type { HostCatalog } from '@core/features/host-catalog/api/node/host-catalog';
import { HostCatalogService } from '@core/features/host-catalog/node/host-catalog-service';
import {
  IntegrationConnectionService,
  setIntegrationConnectionService,
} from '@core/features/integrations/node/integration-connection-service';
import { IntegrationCredentialStore } from '@core/features/integrations/node/integration-credential-store';
import { setIntegrationCredentialStore } from '@core/features/integrations/node/integration-credential-store-instance';
import { createIssueProviderRegistry } from '@core/features/issues/node/registry';
import {
  createPromptLibraryService,
  type PromptLibraryKV,
} from '@core/features/library/node/prompt-library-service';
import { LocalSettingsSync } from '@core/features/machines/node/local-settings-sync';
import type { MissionControlWireService } from '@core/features/mission-control/node/wire-controller';
import { previewServerService } from '@core/features/preview-servers/api/node/preview-server-service-instance';
import { PreviewServerAccessService } from '@core/features/preview-servers/node/preview-server-access-service';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { loadStoredGitSettings } from '@core/features/projects/api/node/settings/effective-settings';
import { ProjectSettingsService } from '@core/features/projects/api/node/settings/project-settings-service';
import {
  createSharedCatalogResolver,
  type SharedCatalogResolver,
} from '@core/features/projects/api/node/shared-catalog';
import type { ProjectDeletionDependencies } from '@core/features/projects/node/operations/deleteProject';
import {
  getProjectById,
  getProjectByPath,
} from '@core/features/projects/node/operations/getProjects';
import { createProjectAttachmentAdapter } from '@core/features/projects/node/project-attachment-adapter';
import { createProjectAttachmentManager } from '@core/features/projects/node/project-attachment-manager';
import { migrateAppWorktreeRootToLocalHostDefault } from '@core/features/projects/node/settings/migrations/app-worktree-root';
import { createSearchService } from '@core/features/search/node/search-service';
import { TaskService } from '@core/features/tasks/api/node/task-service';
import type { TaskSessionCleanup } from '@core/features/tasks/api/node/task-session-cleanup';
import { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import { WorkspaceLinkPublisher } from '@core/features/tasks/node/workspace-link-publisher';
import { installAutomationTelemetry } from '@core/features/telemetry/node/automation-telemetry';
import { installTaskTelemetry } from '@core/features/telemetry/node/task-telemetry';
import { desktopHostEvents } from '@core/features/workbench/node/event-host';
import {
  createWorkspaceLifecycleParticipants,
  deactivateWorkspaceParticipants,
} from '@core/features/workspaces/api/node/lifecycle-participants';
import { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import { acquireWorkspaceRuntime } from '@core/features/workspaces/api/node/runtime-access';
import type { TaskProviderOpts } from '@core/features/workspaces/api/node/workspace-factory';
import { createWorkspaceDeletionSweepKind } from '@core/features/workspaces/node/sweep/workspace-deletion-sweep';
import { WorkspaceRegistryBackfillService } from '@core/features/workspaces/node/sync/workspace-registry-backfill';
import { WorkspaceRegistrySyncService } from '@core/features/workspaces/node/sync/workspace-registry-sync-service';
import {
  FACTORY_ENABLED,
  MISSION_CONTROL_ENABLED,
} from '@core/primitives/app-identity/api/fork-flags';
import { readGitHubOAuthClientId } from '@core/primitives/app-identity/api/github-oauth-app';
import { startPeriodicSweep } from '@core/primitives/periodic-sweep/node/periodic-sweep';
import { DEFAULT_AGENT_GIT_CREDENTIALS } from '@core/primitives/project-settings/api';
import type { HostReachabilityProbe } from '@core/primitives/ssh/api';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { createNotificationService } from '@core/services/notifications/node';
import { PullRequestsRegistration } from '@core/services/pull-requests/node/pull-requests-registration';
import { bindPullRequestSyncIdentityResolver } from '@core/services/pull-requests/node/sync-identity';
import { ReconcileSweepService } from '@core/services/reconcile-sweep/node/reconcile-sweep-service';
import {
  createReconcileSweepTriggers,
  installReconcileSweepTriggers,
} from '@core/services/reconcile-sweep/node/reconcile-sweep-triggers';
import type { AppSettingsKey } from '@core/services/settings/api';
import { createProviderOverrideSettings } from '@core/services/settings/node/provider-settings-service';
import { createHostReachabilityProbe } from '@core/services/ssh/node/host-reachability';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { appService } from '@main/core/app/service';
import {
  createFileSearchRuntime,
  searchFileSearchRoot,
} from '@main/core/file-search/runtime-client';
import { GitRepositoryFetchService } from '@main/core/git/repository/fetch-service';
import { GitRepositoryService } from '@main/core/git/repository/service';
import { providerAccountRegistry } from '@main/core/provider-accounts/provider-account-registry-instance';
import { ensureAbsoluteDir } from '@main/core/runtime/files-helpers';
import {
  createSessionClientsResolver,
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  resolveLifecycleSessionTargets,
  type SessionCleanupDependencies,
} from '@main/core/runtime/operations/session-cleanup';
import { sweepSessionHygiene } from '@main/core/runtime/operations/session-hygiene';
import { createDesktopSessionIntentStores } from '@main/core/runtime/session-intent-stores';
import { executeOAuthFlow } from '@main/core/shared/oauth-flow';
import { getTerminalColorEnv } from '@main/core/terminal-shell/color-env';
import { withCompensation } from '@main/core/utils/compensation';
import { runLocalCommand } from '@main/core/utils/exec';
import { KV } from '@main/db/kv';
import { cleanupLegacyOperationsDatabases } from '@main/db/legacy-operations-cleanup';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { createDesktopWorkspaceRuntimeAcquirer } from '@main/gateway/workspace-runtime';
import { setBrowserCorsRelaxationSettings } from '@main/host/browser/browser-profile-session';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import { HostAttachmentRegistry } from '@main/host/host-attachment-registry';
import { createSystemNotificationSink } from '@main/host/notifications/system-notification-sink';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { toPlaintextSecretStore } from '@main/host/secrets/plaintext-secret-store';
import { setTrayVisible } from '@main/host/tray';
import { installUpdateNotifications } from '@main/host/updates/update-notifications';
import { applyNativeTheme, isAppFocused } from '@main/host/window';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { appScope } from '../../core/app-scope';
import { step } from '../../core/phase';
import { setCoreServiceInstances } from '../../core/service-instances';
import { createFactoryHost } from '../ninebrains/create-factory-host';
import { createIntake } from '../ninebrains/create-intake';
import { createLocalSignals } from '../ninebrains/create-local-signals';
import {
  createNinebrainsServices,
  type NinebrainsLaunchInput,
  type NinebrainsServices,
} from '../ninebrains/create-ninebrains-services';
import { createMissionControlHost } from '../ninebrains/mission-control-host';
import { registerProviderTokenHandlers, wireAccountTelemetry } from '../wiring';
import type { DatabaseBundle } from './database';
import type { InfrastructureBundle } from './infrastructure';

type JiraKVSchema = { creds: { siteUrl?: string; email?: string } };
type InstanceKVSchema = { connection: { instanceUrl?: string } };
type PlaneKVSchema = { connection: { apiBaseUrl?: string; workspaceSlug?: string } };
type GitHubKVSchema = { tokenSource: string };

export type ServicesBundle = {
  readonly account: ReturnType<typeof createEmdashAccountService>;
  readonly automations: AutomationsService;
  readonly github: {
    account: GitHubAccountService;
    cliImport: GitHubCliAccountImportService;
    deviceFlow: GitHubDeviceFlowService;
    legacyTokenImport: GitHubLegacyTokenImportStep;
    repositories: ReturnType<typeof createGitHubRepositoryService>;
  };
  readonly gitCredentials: GitCredentialsService;
  readonly issueProviders: ReturnType<typeof createIssueProviderRegistry>;
  readonly ninebrains: NinebrainsServices;
  readonly hostIsReachable: HostReachabilityProbe;
  readonly catalogs: SharedCatalogResolver;
  readonly hostAttachments: HostAttachmentRegistry;
  readonly hostCatalog: HostCatalog;
  readonly notifications: ReturnType<typeof createNotificationService>;
  readonly previewServerAccess: PreviewServerAccessService;
  readonly promptLibrary: ReturnType<typeof createPromptLibraryService>;
  readonly projectDeletion: ProjectDeletionDependencies;
  readonly projects: ProjectAttachmentManager;
  readonly projectSettings: ProjectSettingsService;
  readonly providerSettings: ReturnType<typeof createProviderOverrideSettings>;
  readonly pullRequestsRegistration: PullRequestsRegistration;
  readonly search: ReturnType<typeof createSearchService>;
  readonly sessionLaunchContexts: TaskSessionLaunchContextResolver;
  readonly taskService: TaskService;
  readonly taskSessions: TaskSessionManager;
  readonly workspacePlacement: WorkspacePlacementResolver;
  readonly conversationSync: ConversationSyncService;
  readonly reconcileSweep: ReconcileSweepService;
  /** Ninebrains E-05. Absent with Mission Control off. */
  readonly localSignals: ReturnType<typeof createLocalSignals> | undefined;
  /** Ninebrains J-03. Absent with the factory off. */
  readonly intake: ReturnType<typeof createIntake> | undefined;
  /** Ninebrains: the one factory client and its devices (V-02), for J-05 and V-05 too. */
  readonly factoryHost: Awaited<ReturnType<typeof createFactoryHost>> | undefined;
  readonly missionControl: MissionControlWireService | undefined;
};

export async function bootServices(
  database: DatabaseBundle,
  infrastructure: InfrastructureBundle,
  desktopRuntimes: DesktopRuntimes
): Promise<ServicesBundle> {
  const { appSettings: appSettingsService, db, sqlite, workspaceIdentity } = database;
  const { clients, broker: runtimes } = desktopRuntimes;
  const getMementosRuntimeClient = async () => clients.mementos;
  const getPullRequestsRuntimeClient = async () => clients.pullRequests;
  previewServerService.attachSshRuntime({
    getConnectionState: (connectionId) =>
      infrastructure.ssh.manager.getConnectionState(connectionId),
    getSshProxy: async (connectionId) => {
      await infrastructure.ssh.ssh.ensureConnected(connectionId);
      const proxy = infrastructure.ssh.manager.getProxy(connectionId);
      if (!proxy) throw new Error(`SSH connection ${connectionId} is not available`);
      return proxy;
    },
    inspectRemotePort: async (connectionId, remotePort) => {
      // Advisory only: rejections here mean "no hint" to the tunnel, which
      // then keeps its blind dual-family dial. The usability guard keeps the
      // probe from triggering workspace-server provisioning as a side effect.
      if (peek(infrastructure.hosts.availability(connectionId)).kind !== 'ready') {
        throw new Error(`No usable workspace server for SSH connection ${connectionId}`);
      }
      const host = infrastructure.hosts.get(hostRef('remote', connectionId));
      if (!host) throw new Error(`Host '${connectionId}' is not managed`);
      const connection = await host.runtime.client();
      const inspected = await runWithTimeout(
        () => connection.client.portForwards.inspect({ port: remotePort }),
        { timeoutMs: 2_000 }
      );
      if (!inspected.success) throw new Error(inspected.error.message);
      return inspected.data;
    },
  });
  const handleSshConnectionEvent = (
    event: Parameters<typeof previewServerService.handleSshConnectionEvent>[0]
  ) => {
    previewServerService.handleSshConnectionEvent(event);
  };
  infrastructure.ssh.manager.on('connection-event', handleSshConnectionEvent);
  appScope.add(() => {
    infrastructure.ssh.manager.off('connection-event', handleSshConnectionEvent);
  });
  const fileSearchRuntime = createFileSearchRuntime(runtimes, {
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
  });
  const handleFileSearchSettingsChanged = (key: AppSettingsKey) => {
    if (key === 'files') void fileSearchRuntime.refreshExclusions();
  };
  appSettingsService.on('app-settings:changed', handleFileSearchSettingsChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleFileSearchSettingsChanged);
  });
  const providerOverrideSettings = createProviderOverrideSettings(db);
  const workspacePlacement = new WorkspacePlacementResolver({
    broker: runtimes,
    getSettings: () => appSettingsService,
    findProjectByPath: (host, projectPath) => getProjectByPath(db, host, projectPath),
    // Placement is record-only and must not depend on Host attachment.
    getStoredProjectWorktreeRoot: async (projectId) => {
      const stored = await loadStoredGitSettings(db, projectId);
      return stored.worktreeRoot;
    },
  });
  const lifecycleParticipants = createWorkspaceLifecycleParticipants({
    acquireFileSearchRoot: fileSearchRuntime.acquireRoot,
    releaseFileSearchRoot: fileSearchRuntime.releaseRoot,
    stopPreviewServers: (projectId, workspaceId) =>
      previewServerService.stopForWorkspace(projectId, workspaceId),
  });
  // Mirrors shared hosts' catalogs. Shared records change through `catalogs`.
  const hostCatalog = new HostCatalogService({
    db,
    hosts: infrastructure.hosts,
    scope: appScope,
    sessions: {
      releaseTask: (taskId) => taskSessionManager.teardownTask(taskId, 'detach'),
      releaseProject: (projectId) => taskSessionManager.teardownAllForProject(projectId, 'detach'),
    },
    getProject: (projectId) => getProjectById(db, projectId),
    getViewStateClient: getMementosRuntimeClient,
    onError: (context, error) => log.warn(context, { error: String(error) }),
  });
  const catalogs = createSharedCatalogResolver({ db, gateway: hostCatalog.gateway });
  const workspaceLinks = new WorkspaceLinkPublisher({ db, catalogs });
  appScope.add(workspaceLinks.start());
  const taskSessionManager = new TaskSessionManager({
    db,
    catalogs,
    runtimes,
    workspaceIdentity,
    deactivateWorkspaceParticipants: (identity) =>
      deactivateWorkspaceParticipants(lifecycleParticipants, identity),
  });
  const tuiConversationDependencies = {
    db,
    getProviderConfig: (providerId: string) => providerOverrideSettings.getItem(providerId),
    getTaskSettings: () => appSettingsService.get('tasks'),
    getTerminalColorEnv,
    // Late-bound: the git-credentials service is constructed further down in
    // this phase; sessions only call this after boot completes.
    resolveSessionGitCredentials: (params: { projectId: string; host: HostRef }) =>
      gitCredentials.resolveSessionSpec(params),
    // Ninebrains: H-05. Throws when the project's host cannot answer.
    getProjectRemoteUrls: async (projectId: string) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success) throw new Error(`Project ${projectId} is not attached`);
      const { git, repository, hasRepository } = attached.data;
      if (!hasRepository) return [];
      const { data } = await git.repository.model.state(repository, 'remotes').snapshot();
      return data.remotes.map((remote) => remote.url);
    },
    // Late-bound: Ninebrains lanes and Brain sessions are constructed after the task service.
    resolveLaneLaunch: (conversationId: string, upstream: NinebrainsLaunchInput) =>
      ninebrains.resolveLaneLaunch(conversationId, upstream),
  };
  const projectAttachmentAdapter = createProjectAttachmentAdapter({
    db,
    catalogs,
    taskSessions: taskSessionManager,
    createGitRepository: (client, repository, resolveEffectiveSettings) =>
      new GitRepositoryService(client, repository, resolveEffectiveSettings),
    createGitRepositoryFetch: (client, repository, getBaseRemote) =>
      new GitRepositoryFetchService(client, repository, getBaseRemote),
    ensureAbsoluteDir: (client, rootPath, absolutePath, options) =>
      ensureAbsoluteDir(async () => client, rootPath, absolutePath, options),
    runtimes,
    getProjectDefaults: async () => {
      const project = await appSettingsService.get('project');
      return { tmuxByDefault: project.tmuxByDefault, tmuxHistoryLimit: project.tmuxHistoryLimit };
    },
    migrateAppWorktreeRoot: async () => {
      const local = await runtimes.client(LOCAL_HOST_REF);
      if (!local.success) throw new Error('local host runtime unavailable');
      const hostSettings = local.data.hostSettings;
      await migrateAppWorktreeRootToLocalHostDefault({
        getAppDefaultWorktreeDirectoryOverride: async () => {
          const { overrides } = await appSettingsService.getWithMeta('localProject');
          return Object.hasOwn(overrides, 'defaultWorktreeDirectory')
            ? overrides.defaultWorktreeDirectory
            : undefined;
        },
        clearAppDefaultWorktreeDirectory: () =>
          appSettingsService.resetField('localProject', 'defaultWorktreeDirectory'),
        localHostSettings: {
          getWorktreeRoot: async () => {
            const state = await hostSettings.get();
            return state.success
              ? { success: true, worktreeRoot: state.data.settings.worktreeRoot }
              : { success: false };
          },
          setWorktreeRoot: async (worktreeRoot) => {
            const result = await hostSettings.update({ worktreeRoot });
            return { success: result.success };
          },
        },
      });
    },
  });
  const projectManager = createProjectAttachmentManager({
    scope: appScope,
    availability: desktopRuntimes.hostAvailability,
    adapter: projectAttachmentAdapter,
  });
  const sessionLaunchContexts = new TaskSessionLaunchContextResolver({
    db,
    projects: projectManager,
    runtimes,
    workspaceIdentity,
  });
  const previewServerAccess = new PreviewServerAccessService({
    projects: projectManager,
    previewServers: previewServerService,
  });
  appScope.add(
    projectEvents.on('project:deleted', (projectId) => {
      previewServerAccess.forgetProject(projectId);
    })
  );
  const projectSettingsService = new ProjectSettingsService({
    db,
    projects: projectManager,
    workspaceIdentity,
  });
  const createConversationProvider = (options: TaskProviderOpts) =>
    new TuiConversationProvider(
      {
        projectId: options.projectId,
        taskId: options.taskId,
        taskPath: options.taskPath,
        host: options.host,
        tuiAgents: options.tuiAgents,
        launchContextSource: options.launchContextSource,
      },
      tuiConversationDependencies
    );
  const workspaceCreations = new WorkspaceCreations();
  // A shared host runs its own sessions; every other task's run in this app's workers.
  const sessionClientsFor = createSessionClientsResolver({ catalogs, runtimes, local: clients });
  const sessionCleanupDependencies: SessionCleanupDependencies = {
    getAcpRuntimeClient: async (host) => (await sessionClientsFor(host)).acp,
    getProjectTerminals: (projectId: string) => {
      const attached = projectManager.requireAttached(projectId);
      return attached.success ? attached.data.terminals : undefined;
    },
    getTerminalsRuntimeClient: async (host) => (await sessionClientsFor(host)).terminals,
    getTuiAgentsRuntimeClient: async (host) => (await sessionClientsFor(host)).tuiAgents,
  };
  const lifecycleSessions: TaskSessionCleanup = {
    resolve: (database, scope, context) =>
      resolveLifecycleSessionTargets(sessionCleanupDependencies, database, scope, context),
    killAcp: (database, scope, targets) =>
      killLifecycleAcpSessions(sessionCleanupDependencies, database, scope, targets),
    killTerminals: (database, scope, context, targets) =>
      killLifecycleTerminalSessions(sessionCleanupDependencies, database, scope, context, targets),
  };
  // Legacy consumers still read raw SSH reachability. Task/workspace mutations use
  // ProjectAttachmentManager.requireAttached instead.
  const hostIsReachable = createHostReachabilityProbe(infrastructure.ssh.manager);
  const taskService = new TaskService({
    db,
    catalogs,
    workspaceLinks,
    projects: projectManager,
    sessions: taskSessionManager,
    workspacePlacement,
    runtimes,
    lifecycleParticipants,
    sessionLaunchContexts,
    createConversationProvider,
    workspaceIdentity,
    creations: workspaceCreations,
    // Plain task deletion (spec §3): no kernel submit; the host-artifact half rides
    // the workspace removal verbs and the reconcile-sweep tombstones.
    deletion: {
      db,
      catalogs,
      runtimes,
      sessionCleanup: lifecycleSessions,
      getMementosRuntimeClient,
      telemetry: telemetryService,
      evictFileSearchRoot: fileSearchRuntime.evictRoot,
    },
  });
  // Ninebrains (docs/UPSTREAM-PATCHES.md): lanes, the Brain, packs and the planner.
  const ninebrains = await createNinebrainsServices({
    db,
    runtimes,
    scope: appScope,
    logger: log,
    taskService,
    workspaceIdentity,
    getMementosRuntimeClient,
    hostDependencies: clients.hostDependencies,
    appSettings: appSettingsService,
    previewServers: previewServerAccess,
    // Built further down; the gates only publish once a job blocks, after boot.
    notifications: () => notificationService,
    pullRequests: clients.pullRequests,
    // K-02: the account the project is pinned to, resolved by the services built further down.
    builderToken: async (projectId) => {
      const account = (await resolveProjectGitHubAccount(hostCatalog.currentProjectId(projectId)))
        .value;
      if (account?.host !== 'github.com') return null;
      const token = await githubApiAuthService.getToken(account.host, {
        accountId: account.accountId,
      });
      return token.success ? token.data : null;
    },
    conversations: {
      create: (params) =>
        createConversation(params, {
          db,
          catalogs,
          telemetry: telemetryService,
          taskSessions: taskSessionManager,
          withCompensation,
          runtimes,
          hostIsReachable,
          workspaceIdentity,
        }),
      launch: (input) =>
        launchTuiConversation({
          ...input,
          database: db,
          telemetry: telemetryService,
          taskSessions: taskSessionManager,
        }),
    },
  });
  const searchService = createSearchService({
    db,
    sqlite,
    acquireWorkspaceRuntime: (workspaceId) =>
      acquireWorkspaceRuntime(runtimes, workspaceIdentity, workspaceId),
    searchFileSearchRoot,
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
    tasks: taskService,
  });
  searchService.initialize();
  const automationRuntime = {
    runtimes,
    getProjectById: (projectId: string) => getProjectById(db, projectId),
  };
  const automationsService = new AutomationsService({
    db,
    runtime: automationRuntime,
    buildDeployment: (automation) =>
      buildAutomationDeployment(
        {
          db,
          getProjectById: (projectId) => getProjectById(db, projectId),
          getRepoFacts: async (project) => {
            const attached = projectManager.requireAttached(project.id);
            return attached.success ? attached.data.repoFacts.get() : null;
          },
          resolveWorkspace: (workspaceId) => workspaceIdentity.resolve(workspaceId),
          resolveWorktreePool: (project) => workspacePlacement.resolveWorktreePool(project),
        },
        automation
      ),
  });
  installAutomationTelemetry(telemetryService, automationsService);
  installTaskTelemetry(telemetryService, taskService, taskSessionManager);

  // Unmigrated string-typed consumers get the documented plaintext view over
  // the Secret-typed secrets store (see toPlaintextSecretStore).
  const plaintextSecrets = toPlaintextSecretStore(encryptedAppSecretsStore);
  const accountCredentials = new AccountCredentialStore(plaintextSecrets, log);
  const accountService = createEmdashAccountService({
    authServerClient: new AccountAuthServerClient(),
    credentials: accountCredentials,
    keyValueStore: new AppDbKeyValueStore<AccountKVSchema>(db, 'account', log),
    oauthClient: new AccountOAuthClient(executeOAuthFlow),
    providerTokenDispatcher: new ProviderTokenDispatcher(providerTokenRegistry),
  });
  const promptLibraryService = createPromptLibraryService({
    db,
    keyValueStore: new AppDbKeyValueStore<PromptLibraryKV>(db, 'prompt-library', log),
  });
  const notificationService = createNotificationService({
    db,
    settings: appSettingsService,
    isAppFocused,
    onAgentEvent: (handler) => agentStatusService.on('agent:event', handler),
    resolveProviderName: (providerId) => {
      try {
        return getPluginMetadata(providerId).name;
      } catch {
        return providerId;
      }
    },
    logger: log,
    createSystemSink: createSystemNotificationSink,
  });
  const integrationCredentialStore = new IntegrationCredentialStore(
    providerAccountRegistry,
    {
      secrets: plaintextSecrets,
      kv: {
        jira: new KV<JiraKVSchema>('jira'),
        gitlab: new KV<InstanceKVSchema>('gitlab'),
        forgejo: new KV<InstanceKVSchema>('forgejo'),
        plane: new KV<PlaneKVSchema>('plane'),
      },
    },
    log
  );
  setIntegrationCredentialStore(integrationCredentialStore);
  setIntegrationConnectionService(
    new IntegrationConnectionService(integrationCredentialStore, telemetryService, log)
  );
  const githubKV = new KV<GitHubKVSchema>('github');
  const legacyGitHubTokens = new LegacyGitHubTokenMigrationStore(plaintextSecrets, {
    getTokenSource: () => githubKV.get('tokenSource'),
    clearTokenSource: () => githubKV.del('tokenSource'),
  });
  const githubCliImporter = new GitHubCliAccountImportService(
    providerAccountRegistry,
    runLocalCommand,
    githubIdentityClient
  );
  const githubAccountService = new GitHubAccountService(
    providerAccountRegistry,
    githubCliImporter,
    clearOctokitCache
  );
  const githubApiAuthService = new GitHubApiAuthService(providerAccountRegistry);
  const resolveProjectGitHubAccount = createProjectGitHubAccountResolver({
    getProjectById: (projectId) => getProjectById(db, projectId),
    getStoredGitSettings: (projectId) => loadStoredGitSettings(db, projectId),
    getRepoFacts: async (project) => {
      const attached = projectManager.requireAttached(project.id);
      return attached.success ? attached.data.repoFacts.get() : null;
    },
    listAccounts: () => githubAccountService.listAccounts(),
  });
  // Emdash git credential helper (spec: github-git-settings §4): loopback
  // server holding tokens desktop-side plus the policy seam consumed by the
  // terminals/source-control controllers and TUI sessions.
  const gitCredentialServer = new GitCredentialServer({
    // A session started before its project id was merged still asks with the old id.
    resolveProjectGitHubAccount: (projectId) =>
      resolveProjectGitHubAccount(hostCatalog.currentProjectId(projectId)),
    listAccounts: () => githubAccountService.listAccounts(),
    getToken: (host, context) => githubApiAuthService.getToken(host, context),
    logger: log,
    persistence: {
      load: async () =>
        (await encryptedAppSecretsStore.getSecret(GIT_CREDENTIAL_CHANNELS_SECRET_KEY))?.expose() ??
        null,
      save: (serialized) =>
        encryptedAppSecretsStore.setSecret(
          GIT_CREDENTIAL_CHANNELS_SECRET_KEY,
          secret(serialized, GIT_CREDENTIAL_CHANNELS_SECRET_KEY)
        ),
    },
  });
  // Ninebrains: listen now, so agent sessions that survived the restart can push (#150).
  void gitCredentialServer.start().catch((error) => {
    log.warn('git credential server failed to start', { error: String(error) });
  });
  appScope.add(() => {
    gitCredentialServer.stop();
  });
  const gitCredentials = createGitCredentialsService({
    getAgentGitCredentialsSetting: async (projectId) => {
      const settings = await loadStoredGitSettings(db, projectId);
      return settings.agentGitCredentials ?? DEFAULT_AGENT_GIT_CREDENTIALS;
    },
    resolveProjectGitHubAccount,
    listAccounts: () => githubAccountService.listAccounts(),
    channels: gitCredentialServer,
    logger: log,
  });
  const issueProviders = createIssueProviderRegistry({
    github: {
      accounts: providerAccountRegistry,
      auth: githubApiAuthService,
      logger: log,
      resolveProjectGitHubAccount,
    },
  });
  const resolveProjectRepositoryUrls = async (projectId: string): Promise<string[]> => {
    const attached = projectManager.requireAttached(projectId);
    if (!attached.success || !attached.data.hasRepository) return [];
    const remotes = (
      await attached.data.git.repository.model.state(attached.data.repository, 'remotes').snapshot()
    ).data.remotes;
    const resolved = await Promise.all(
      remotes.map(async (remote) => await githubRepositoryResolver.resolve(remote.url))
    );
    return [
      ...new Set(
        resolved.flatMap((repository) =>
          repository.success ? [repository.data.repositoryUrl] : []
        )
      ),
    ];
  };
  const pullRequestsRegistration = new PullRequestsRegistration({
    getClient: getPullRequestsRuntimeClient,
    onProjectOpened: (handler) => projectManager.on('projectOpened', handler),
    onProjectClosed: (handler) => projectManager.on('projectClosed', handler),
    onTaskProvisioned: (handler) => taskSessionManager.hooks.on('task:provisioned', handler),
    subscribeToProjectRemotes: (projectId, handler) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success || !attached.data.hasRepository) return undefined;
      return attached.data.gitRepository.subscribeRemotes(handler);
    },
    resolveProjectRepositoryUrls,
    // Translates resolver provenance into the registration's structural
    // contract so per-sync identity fails closed with an honest status
    // (spec: github-git-settings §7/§8).
    resolveProjectAuthContext: async (projectId) => {
      const account = await resolveProjectGitHubAccount(projectId);
      if (account.value !== null) return ok({ accountId: account.value.accountId });
      switch (account.provenance.kind) {
        case 'set':
          return err({ type: 'disabled', message: 'GitHub is disabled for this project.' });
        case 'unresolvable':
        case 'broken-setting':
          return err({
            type: 'account_selection_failed',
            message: 'The selected GitHub account is no longer connected.',
          });
        default:
          return err({
            type: 'unconfigured',
            message: 'No GitHub account is configured for this project.',
          });
      }
    },
  });
  // Answers the PR worker's per-sync "as whom" requests through the blessed
  // resolver (spec: github-git-settings §8); before this binding, identity
  // requests fail closed and the worker skips the sync.
  bindPullRequestSyncIdentityResolver((repositoryUrl) =>
    pullRequestsRegistration.resolveSyncIdentity(repositoryUrl)
  );
  const githubRepositories = createGitHubRepositoryService(githubApiAuthService);
  const githubAuthPlugin = integrationPluginRegistry.get('github');
  const githubDeviceMethod = githubAuthPlugin?.capabilities.auth.methods.find(
    (candidate) => candidate.kind === 'oauth-device'
  );
  if (!githubDeviceMethod || githubDeviceMethod.kind !== 'oauth-device') {
    throw new Error('GitHub integration plugin does not declare an oauth-device auth method.');
  }
  const githubDeviceFlow = new GitHubDeviceFlowService({
    accountStore: providerAccountRegistry,
    identityClient: githubIdentityClient,
    publishEvent: (event) => githubEvents.emit(undefined, event),
    createDeviceAuth: defaultGitHubDeviceAuthFactory,
    config: {
      // Ninebrains: our own OAuth App client ID from the build env (empty disables device flow).
      clientId: readGitHubOAuthClientId(),
      scopes: githubDeviceMethod.scopes,
    },
  });
  // Run-once upgrade step (spec: github-git-settings §10): the legacy
  // single-token import lives behind an app-DB done-flag instead of a
  // recurring startup backfill. The KV github-account backfill retired into
  // Drizzle data migration 0046.
  const githubLegacyTokenImport = new GitHubLegacyTokenImportStep(
    db,
    providerAccountRegistry,
    legacyGitHubTokens,
    githubIdentityClient
  );
  const githubServices = {
    account: githubAccountService,
    cliImport: githubCliImporter,
    deviceFlow: githubDeviceFlow,
    legacyTokenImport: githubLegacyTokenImport,
    repositories: githubRepositories,
  };
  setCoreServiceInstances({
    account: accountService,
    appSettings: appSettingsService,
    notifications: notificationService,
    promptLibrary: promptLibraryService,
    providerSettings: providerOverrideSettings,
  });
  try {
    await step('services:telemetry-init', () =>
      telemetryService.initialize({
        appVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        installSource: app.isPackaged ? 'dmg' : 'dev',
      })
    );
  } catch (error) {
    log.warn('telemetry init failed:', error);
  }

  wireAccountTelemetry(accountService);
  projectSettingsService.initialize();
  pullRequestsRegistration.initialize();
  appService.initialize({
    acquireWorkspaceRuntime: createDesktopWorkspaceRuntimeAcquirer(runtimes, workspaceIdentity),
    emitHostEvent: (event) => desktopHostEvents.emit(undefined, event),
  });
  await step('services:app-settings-init', () => appSettingsService.initialize());
  setTrayVisible((await appSettingsService.get('interface')).showTrayIcon);
  applyNativeTheme(await appSettingsService.get('theme'));
  await step('services:automations-init', () => automationsService.initialize());
  await step('services:notifications-init', () => notificationService.initialize());
  installUpdateNotifications(notificationService);
  browserWebContentsRegistry.setKeyboardSettings(await appSettingsService.get('keyboard'));
  setBrowserCorsRelaxationSettings(await appSettingsService.get('browser'));
  await step('services:prompt-library-init', () => promptLibraryService.initialize());
  // Plain project deletion (spec §3): the cascade reuses the task session cleanup and
  // the workspace removal verbs; nothing submits to the operations kernel.
  const projectDeletion: ProjectDeletionDependencies = {
    db,
    catalogs,
    runtimes,
    automations: automationsService,
    getMementosRuntimeClient,
    logger: log,
    projects: projectManager,
    pullRequests: pullRequestsRegistration,
    sessionCleanup: lifecycleSessions,
    telemetry: telemetryService,
  };
  // Push-based mirror of each host's workspace registry (ADR 0005).
  const workspaceRegistrySync = new WorkspaceRegistrySyncService({
    db,
    runtimes,
    scope: appScope,
    onError: (context, error) => log.warn(context, { error }),
  });
  const workspaceRegistryBackfill = new WorkspaceRegistryBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationSync = new ConversationSyncService({
    db,
    runtimes,
    scope: appScope,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationBackfill = new ConversationBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  // The operations kernel is gone (ADR 0006 demolition): best-effort cleanup of the
  // orphaned SQLite store older builds left next to the app database.
  cleanupLegacyOperationsDatabases(log);
  // The reconcile sweep (ADR 0006): tombstoned mirror rows are the durable deletion
  // queue; they converge whenever their host is reachable. Boot trigger: the local
  // host attaches once its registry sync is up; the service's internal 10-minute
  // backstop is the retry vehicle (per-item backoff, no separate scheduler).
  const reconcileSweep = new ReconcileSweepService({
    scope: appScope,
    onError: (context, error) => log.warn(context, { error: String(error) }),
  });
  reconcileSweep.registerKind(createWorkspaceDeletionSweepKind({ db, runtimes }));
  // Conversations sweep after workspaces: the same-host ordering heuristic lets a
  // workspace cascade's freshly written conversation tombstones converge in the same
  // pass; correctness never depends on the order (ADR 0006).
  reconcileSweep.registerKind(createConversationDeletionSweepKind({ db, runtimes }));
  const hostAttachments = new HostAttachmentRegistry({
    scope: appScope,
    hosts: infrastructure.hosts,
    logger: log,
  });
  // Registration order is the per-host convergence order. Backfills precede the
  // authoritative live subscription, and workspace convergence precedes deletion sweeps.
  hostAttachments.register({
    label: 'conversation-sync',
    async attach(host) {
      await conversationBackfill.backfillHost(host);
      await conversationSync.attachHost(host);
    },
    detach: (host) => conversationSync.detachHost(host),
  });
  hostAttachments.register({
    label: 'workspace-registry-sync',
    async attach(host) {
      const backfill = await workspaceRegistryBackfill.backfillHost(host);
      if (backfill.status !== 'complete') return;
      await workspaceRegistrySync.attachHost(host);
      reconcileSweep.attachHost(host);
      // The catalog names workspaces by the host's ids, so it follows their backfill.
      await hostCatalog.attachHost(host);
    },
    detach(host) {
      hostCatalog.detachHost(host);
      workspaceRegistrySync.detachHost(host);
      reconcileSweep.detachHost(host);
    },
  });
  hostAttachments.register({
    label: 'automations-tombstone-sweep',
    attach: async (host) => {
      if (!isLocalHostRef(host)) await automationsService.sweepDeletionTombstones();
    },
    detach: () => {},
  });
  // "Sync local settings" (spec: release-code-prep §6): mirror the local
  // watcherExclude to hosts whose toggle is ON — on attach, on local change,
  // and when the toggle flips ON. Fire-and-forget so a slow host never blocks
  // the per-host attachment chain; failures are logged inside the service.
  const localSettingsSync = new LocalSettingsSync({
    runtimes,
    getWatcherExclude: async () => (await appSettingsService.get('files')).watcherExclude,
    isSyncEnabled: async (connectionId) => {
      const machines = await infrastructure.ssh.machines.getMachines();
      return machines.find((machine) => machine.id === connectionId)?.syncLocalSettings ?? false;
    },
    logger: log,
  });
  hostAttachments.register({
    label: 'local-settings-sync',
    attach: (host) => {
      void localSettingsSync.attachHost(host);
    },
    detach: (host) => localSettingsSync.detachHost(host),
  });
  const handleLocalSettingsSyncChanged = (key: AppSettingsKey) => {
    if (key === 'files') void localSettingsSync.handleLocalSettingsChanged();
  };
  appSettingsService.on('app-settings:changed', handleLocalSettingsSyncChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleLocalSettingsSyncChanged);
  });
  appScope.add(
    infrastructure.ssh.machines.on('machine:sync-local-settings-changed', (event) => {
      void localSettingsSync.handleSyncToggled(event.connectionId, event.enabled);
    })
  );
  // Tombstoned-while-reachable trigger: constructed here (composition root) and
  // installed on the module bridge the tombstone write paths poke.
  const reconcileSweepTriggers = createReconcileSweepTriggers();
  installReconcileSweepTriggers(reconcileSweepTriggers);
  appScope.add(
    reconcileSweepTriggers.subscribe((host) => {
      void reconcileSweep.sweepHost(host);
    })
  );
  const sessionHygieneDependencies = {
    agentStatus: agentStatusService,
    createSessionIntentStores: createDesktopSessionIntentStores,
    logger: log,
  };
  const sessionHygieneSweep = startPeriodicSweep({
    scope: appScope,
    intervalMs: 10 * 60 * 1000,
    run: () => sweepSessionHygiene(db, sessionHygieneDependencies),
    onError: (error) => {
      log.warn('session hygiene sweep failed', { error: String(error) });
    },
  });
  void sessionHygieneSweep.runNow().catch((error) => {
    log.warn('session hygiene sweep failed', { error: String(error) });
  });
  // Ninebrains: tasks archived past the retention window are deleted with their worktree
  // and branch. Hourly: the query is cheap, and Projects attach after boot, so an
  // immediate run would mostly skip. Settings → Tasks has a "Clean up now" for impatience.
  startPeriodicSweep({
    scope: appScope,
    intervalMs: 60 * 60 * 1000,
    run: async () => {
      const settings = await appSettingsService.get('tasks');
      if (!settings.cleanUpArchivedWorktrees) return;
      await taskService.cleanUpArchivedTasks({
        retentionDays: settings.archivedTaskRetentionDays,
      });
    },
    onError: (error) => {
      log.warn('archived task cleanup failed', { error: String(error) });
    },
  });
  registerProviderTokenHandlers();
  // Ninebrains: E-05 local signals, dark until Mission Control ships.
  const localSignals = MISSION_CONTROL_ENABLED
    ? createLocalSignals({
        db,
        scope: appScope,
        ninebrains,
        publish: (notification) => void notificationService.publish(notification),
      })
    : undefined;
  // Ninebrains: V-02's one gateway client and devices, and E-03's escalation bridge on it. Dark
  // until the factory ships.
  const factoryHost = FACTORY_ENABLED
    ? await createFactoryHost({
        db,
        scope: appScope,
        runtimes,
        ninebrains,
        localSignals,
        budgets: () => appSettingsService.get('ninebrains.factoryBudgets'),
        onSettingsChanged: (listener) => {
          appSettingsService.on('app-settings:changed', listener);
          return () => appSettingsService.off('app-settings:changed', listener);
        },
      })
    : undefined;
  // ponytail: intake and Mission Control take the host as it was at start; an address set later in
  // Machines reaches them at the next start (the bridge follows at once).
  // Ninebrains: J-03 GitHub issue intake and J-05 host Pause and proposals, dark like the above.
  const intake = FACTORY_ENABLED
    ? createIntake({
        db,
        scope: appScope,
        ninebrains,
        github: {
          listAccounts: () => githubAccountService.listAccounts(),
          getToken: (host, context) => githubApiAuthService.getToken(host, context),
        },
        resolveProjectRepositoryUrls,
        factoryClient: factoryHost?.current()?.client,
      })
    : undefined;
  // Ninebrains: V-05, the host in Mission Control and Settings. Without a gateway it is this Mac only.
  const missionControl = FACTORY_ENABLED
    ? createMissionControlHost({
        host: factoryHost?.current(),
        brain: ninebrains.brain,
        jobs: () => peek(ninebrains.brain.views.allJobs),
        longHeldLeases,
        scope: appScope,
        onError: (error) => log.warn('factory host not reachable', { error: String(error) }),
      })
    : undefined;
  return {
    factoryHost,
    missionControl,
    intake,
    localSignals,
    account: accountService,
    automations: automationsService,
    github: githubServices,
    gitCredentials,
    hostIsReachable,
    hostAttachments,
    hostCatalog,
    catalogs,
    issueProviders,
    ninebrains,
    notifications: notificationService,
    previewServerAccess,
    promptLibrary: promptLibraryService,
    projectDeletion,
    projects: projectManager,
    projectSettings: projectSettingsService,
    providerSettings: providerOverrideSettings,
    pullRequestsRegistration,
    search: searchService,
    sessionLaunchContexts,
    taskService,
    taskSessions: taskSessionManager,
    workspacePlacement,
    conversationSync,
    reconcileSweep,
  };
}

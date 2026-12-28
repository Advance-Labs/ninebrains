import { randomUUID } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { Result } from '@emdash/shared';
import { Brain } from '@ninebrains/brain-core';
import { eq } from 'drizzle-orm';
import { app } from 'electron';
import { BRAIN_DB_FILENAME, openBrainStore } from '@core/features/brain/node/brain-db';
import {
  BrainService,
  type BrainLaneInfo,
  type BrainLanesPort,
} from '@core/features/brain/node/brain-service';
import { FactoryBudgetGate } from '@core/features/brain/node/budgets';
import { createBrainHostOps } from '@core/features/brain/node/cli-host';
import { startBrainEndpoint } from '@core/features/brain/node/endpoint';
import { createMementoBrainSessionsPersistence } from '@core/features/brain/node/sessions-persistence';
import { ExecRunSupervisor } from '@core/features/exec-runs/api/node/run-supervisor';
import type { ExecProvider } from '@core/features/exec-runs/api/node/types';
import {
  defaultSlotDir,
  gateCommandSlots,
  limitShellCommands,
  startGateBroker,
} from '@core/features/gates/node/capabilities/command-slots';
import { createFetchText } from '@core/features/gates/node/capabilities/fetch-text';
import { isBlockedAddress } from '@core/features/gates/node/capabilities/ip-policy';
import {
  createPrepareReviewCheckout,
  prepareReviewCheckout,
  readLaneHead,
} from '@core/features/gates/node/capabilities/review-checkout';
import { createRunCommand } from '@core/features/gates/node/capabilities/run-command';
import { createSpawnReviewer } from '@core/features/gates/node/capabilities/spawn-reviewer';
import { createGateRigor, createGatesServices } from '@core/features/gates/node/gates-services';
import { createProjectPrefsService } from '@core/features/gates/node/project-prefs-service';
import { createMementoProjectPrefsStore } from '@core/features/gates/node/rigor/project-prefs';
import type { GateLaneTarget, NotificationPublisher } from '@core/features/gates/node/runner/ports';
import type { GatesWireService } from '@core/features/gates/node/wire-controller';
import { createFactoryLanding } from '@core/features/landing/node/factory-landing';
import {
  createLandingSync,
  type LandingSync,
  type PullRequestReads,
} from '@core/features/landing/node/landing-sync';
import type { LandingWireService } from '@core/features/landing/node/wire-controller';
import { createJobWorktrees } from '@core/features/lanes/node/job-worktrees';
import type { LaneService } from '@core/features/lanes/node/lane-service';
import {
  createConversationsPort,
  createLaneService,
  createProjectsPort,
  createTasksPort,
  type LaneServicesDependencies,
} from '@core/features/lanes/node/ninebrains-services';
import { createPacksService, type PacksService } from '@core/features/packs/node/packs-service';
import { createMementoPackPrefsStore } from '@core/features/packs/node/prefs-store';
import { createEnvSecretResolver } from '@core/features/packs/node/secrets';
import { createRuntimeSkillsPort } from '@core/features/packs/node/skills-runtime-port';
import { createBrainPlanTarget } from '@core/features/planner/node/brain-plan-target';
import { createMementoCanvasStore } from '@core/features/planner/node/canvas-store';
import {
  createPlannerService,
  type PlannerService,
} from '@core/features/planner/node/planner-service';
import type { PreviewServerAccessOperations } from '@core/features/preview-servers/node/preview-server-access-service';
import { createProfileKeyStore } from '@core/features/routing/node/keys';
import { createProfilesRepo } from '@core/features/routing/node/profiles-repo';
import {
  createRoutingService,
  type RoutingService,
} from '@core/features/routing/node/routing-service';
import { createConnectionTester } from '@core/features/routing/node/test-connection';
import {
  FACTORY_ENABLED,
  MODEL_PROFILES_ENABLED,
} from '@core/primitives/app-identity/api/fork-flags';
import { previewServerUrl } from '@core/primitives/preview-servers/api';
import { tasks } from '@core/services/app-db/node/schema';
import type { AppSettingsService } from '@core/services/settings/node/app-settings-service';
import {
  brainStopControls,
  registerAgentStopControls,
} from '@main/host/ninebrains/agent-stop-controls';
import { createElectronCdpGateHost } from '@main/host/ninebrains/electron-gate-host';
import { confirmPresence } from '@main/host/presence';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { resolveBrainMcpBin } from './brain-mcp-bin';
import { createFactoryReadiness, type FactoryInputs } from './factory-readiness';
import {
  createKeychainSecretResolver,
  createKeychainSecretStore,
} from './keychain-secret-resolver';
import { createMementoRowPort } from './memento-row-port';
import { createReviewRoot } from './review-root';
import { routeReviewer } from './reviewer-route';

/** What upstream passes to `resolveLaneLaunch` (the patched TuiConversationProvider). */
export type NinebrainsLaunchInput = {
  extraArgs: readonly string[];
  autoApprove: boolean;
  cwd: string;
};

export type NinebrainsServicesDependencies = LaneServicesDependencies & {
  /** The host-dependencies resolver: absolute CLI paths for unattended runs (SEC-16). */
  hostDependencies: {
    resolver: {
      resolve(input: { id: string }): Promise<Result<{ path: string }, unknown>>;
    };
  };
  /** Source of the `ninebrains.gates` rigor settings. */
  appSettings: Pick<AppSettingsService, 'get' | 'on' | 'off' | 'update'>;
  /** A lane's preview URL for the screenshot gate comes from its task workspace's servers. */
  previewServers: Pick<PreviewServerAccessOperations, 'listForWorkspace'>;
  /** Late-bound: the notification service is built after this factory runs. */
  notifications: () => NotificationPublisher;
  /** Software factory K-02, late-bound too: the project's GitHub token, the builder PAT. */
  builderToken(projectId: string): Promise<string | null>;
  /** K-03: synced PR data, read only. */
  pullRequests: PullRequestReads;
};

export type NinebrainsServices = {
  readonly lanes: LaneService;
  readonly brain: BrainService;
  readonly packs: PacksService;
  readonly planner: PlannerService;
  /** The Job verification modal plus Settings → Gates (the per-project test command). */
  readonly gates: GatesWireService;
  readonly routing: RoutingService;
  /** Undefined without `FACTORY_ENABLED`. */
  readonly landing: LandingWireService | undefined;
  /** Software factory: the persisted budgets and Pause. Undefined with FACTORY_ENABLED off. */
  readonly factoryGate: FactoryBudgetGate | undefined;
  /**
   * Starts following PRs and base CI, and lets factory jobs run once `intake` has read their issues.
   * Called last: the first poll already needs the project's GitHub account.
   */
  startFactory(intake: FactoryInputs['intake'], hostPause?: FactoryInputs['hostPause']): void;
  resolveLaneLaunch(
    conversationId: string,
    upstream: NinebrainsLaunchInput
  ): { extraArgs: string[]; providerVars: Record<string, string> } | undefined;
};

const isInside = (path: string, root: string) => path === root || path.startsWith(root + sep);

/**
 * The one Ninebrains factory `services.ts` calls: the Brain DB and endpoint,
 * the exec supervisor, packs, planner, lanes, the Brain service and the gates.
 * Lanes and the Brain may not import each other's `node/`, so they meet here
 * through narrow ports, with a late binding for the lanes side.
 */
export async function createNinebrainsServices(
  deps: NinebrainsServicesDependencies
): Promise<NinebrainsServices> {
  const onError = (context: string, error: unknown) =>
    deps.logger.warn(context, { error: error instanceof Error ? error.message : String(error) });
  const userDataDir = app.getPath('userData');

  // The Brain needs the gate floor at construction, so rigor comes first.
  const rigor = createGateRigor({
    settings: {
      get: () => deps.appSettings.get('ninebrains.gates'),
      onChange: (fn) => {
        const listener = (key: string) => key === 'ninebrains.gates' && fn();
        deps.appSettings.on('app-settings:changed', listener);
        return () => deps.appSettings.off('app-settings:changed', listener);
      },
    },
    prefs: createMementoProjectPrefsStore(deps.getMementosRuntimeClient),
    onError,
  });

  const opened = openBrainStore(join(userDataDir, BRAIN_DB_FILENAME));
  const brain = new Brain({
    reserveSourcedJobs: FACTORY_ENABLED,
    store: opened.store,
    resolveGateFloor: rigor.resolveGateFloor,
    onListenerError: (error) => onError('brain: event listener failed', error),
  });
  const endpoint = await startBrainEndpoint({
    brain,
    userDataDir,
    onInternalError: (error) => onError('brain: endpoint internal error', error),
  });

  const packs = createPacksService({
    prefs: createMementoPackPrefsStore(deps.getMementosRuntimeClient),
    secrets: createKeychainSecretResolver(
      encryptedAppSecretsStore,
      createEnvSecretResolver(process.env)
    ),
    secretStore: createKeychainSecretStore(encryptedAppSecretsStore),
    skills: createRuntimeSkillsPort(deps.runtimes),
    userPacksDir: join(userDataDir, 'ninebrains', 'packs'),
    onWarning: (message) => deps.logger.warn(message),
  });

  let lanes: LaneService | null = null;
  const laneInfos = (): BrainLaneInfo[] => {
    if (!lanes) return [];
    const service = lanes;
    return service.boardSnapshot().tabs.flatMap((tab) =>
      tab.slots.flatMap((lane) =>
        lane
          ? [
              {
                laneId: lane.laneId,
                projectId: lane.projectId,
                provider: lane.provider,
                taskId: lane.taskId,
                conversationId: lane.conversationId,
                asleep: lane.asleep,
                sessionRunning: lane.session === 'running',
                agent: service.agentStateOf(lane.conversationId),
                worktreePath: service.worktreePathOf(lane.laneId),
                mode: lane.runMode ?? 'attended',
                ...(lane.roleId ? { roleId: lane.roleId } : {}),
                ...(lane.model ? { model: lane.model } : {}),
                ...(lane.subagentModel ? { subagentModel: lane.subagentModel } : {}),
                ...(lane.authProfileId ? { authProfileId: lane.authProfileId } : {}),
              },
            ]
          : []
      )
    );
  };
  // Software factory (K-01): job worktrees. Dark without FACTORY_ENABLED.
  const jobWorktrees = FACTORY_ENABLED
    ? createJobWorktrees({
        brain,
        projects: createProjectsPort(deps),
        tasks: createTasksPort(deps),
        freeDiskGb: async () => {
          const disk = await statfs(userDataDir);
          return (disk.bavail * disk.bsize) / 1e9;
        },
      })
    : undefined;
  const laneWorktrees = () => [
    ...laneInfos().flatMap((lane) => lane.worktreePath ?? []),
    ...(jobWorktrees?.roots() ?? []),
  ];

  // Review checkouts live outside <userData>: gate commands run in them, and M4 denies all of
  // <userData> to gate commands. A new mkdtemp root per boot (T34), removed on shutdown.
  const reviewRoot = createReviewRoot();
  deps.scope.add(() => reviewRoot.dispose());
  // #158: sandboxed workers cannot write the gate leases, so the app takes their slots.
  deps.scope.add(startGateBroker(gateCommandSlots()));
  const checkoutRoot = reviewRoot.path;
  // K-02: factory gates run on a clean checkout. Its own root, because gate commands are denied
  // the reviewer's.
  const gateRoot = FACTORY_ENABLED ? createReviewRoot() : undefined;
  if (gateRoot) deps.scope.add(() => gateRoot.dispose());

  const supervisor = new ExecRunSupervisor({
    userDataDir,
    resolveBinary: async (provider) => {
      const resolved = await deps.hostDependencies.resolver.resolve({ id: provider });
      if (!resolved.success) throw new Error(`${provider} is not installed on this machine.`);
      return resolved.data.path;
    },
    allowedRoots: () => [...laneWorktrees(), checkoutRoot],
    // T43: a run's own lane worktree is a single-run root, so it may be the cwd itself; the
    // review-checkout root holds several checkouts and is never listed here.
    exactRootsAllowed: laneWorktrees,
    maxConcurrentRuns: 4,
  });
  // SEC-41 refusals. SEC-33's security_events table is still open, so they go to the log.
  deps.scope.add(
    supervisor.onEvent((event) => {
      if (event.type === 'security') {
        deps.logger.warn('ninebrains: security event', {
          runId: event.runId,
          kind: event.kind,
          detail: event.detail,
        });
      }
    })
  );

  // Model routing (docs/plans/2026-09-12-model-routing.md): profiles in the Brain DB, keys in
  // the keychain (SEC-40), Test connection under the SEC-21 address policy.
  //
  // T47: `MODEL_PROFILES_ENABLED` (fork-flags.ts) is now always true — the feature ships in every
  // build. Whether it's actually active is the user's own `ninebrains.routing.profilesEnabled`
  // setting (default false), read live here and in `routeReviewer` below, never cached at boot,
  // so a toggle in Settings → Models takes effect immediately, not on the next restart.
  const profilesEnabled = async () =>
    MODEL_PROFILES_ENABLED && (await deps.appSettings.get('ninebrains.routing')).profilesEnabled;
  // The one place the reviewer pin is read (SEC-42). `routeReviewer` and `agentCliStatus` both
  // take this exact closure — a second read of the setting here would risk agreeing on
  // `profilesEnabled` but disagreeing on the pin the moment it changes mid-request; one closure
  // makes that structurally impossible, not just unlikely.
  const reviewerProfileId = async () =>
    (await profilesEnabled())
      ? (await deps.appSettings.get('ninebrains.routing')).reviewerProfileId
      : null;
  const routing = createRoutingService({
    enabled: profilesEnabled,
    profiles: createProfilesRepo(opened.connection),
    keys: createProfileKeyStore(encryptedAppSecretsStore),
    testConnection: createConnectionTester({ isBlockedAddress }),
    onError,
    resolveInstalled: async (provider) => {
      const resolved = await deps.hostDependencies.resolver.resolve({ id: provider });
      return resolved.success
        ? { installed: true, path: resolved.data.path }
        : { installed: false, path: null };
    },
    reviewerProfileId,
  });

  const brainLanes: BrainLanesPort = {
    list: laneInfos,
    async sendInput(conversationId, data) {
      const client = await deps.runtimes.client(LOCAL_HOST_REF);
      if (!client.success) throw new Error('The local runtime is unavailable.');
      const sent = await client.data.tuiAgents.sendInput({ conversationId, data });
      if (!sent.success) throw new Error(`input failed: ${JSON.stringify(sent.error)}`);
    },
    async stop(laneId) {
      const stopped = await lanes?.stopLane(laneId);
      if (stopped && !stopped.success) throw new Error(stopped.error.message);
    },
    async setMode(laneId, mode) {
      const set = await lanes?.setLaneMode(laneId, mode);
      if (!set?.success) throw new Error(set?.error.message ?? 'Lanes are not ready.');
    },
    subscribe: (listener) => lanes?.onChange(listener) ?? (() => {}),
    refresh: () => lanes?.refresh(),
  };

  // Software factory (J-02): budgets and the persistent Pause. Dark without FACTORY_ENABLED.
  // Intake and landing sync are built later; until `startFactory` binds them no factory job starts.
  const readiness = createFactoryReadiness();
  const factoryProfiles = createProfilesRepo(opened.connection);
  const factory = FACTORY_ENABLED
    ? {
        gate: new FactoryBudgetGate({
          brain,
          ready: readiness.ready,
          budgets: () => deps.appSettings.get('ninebrains.factoryBudgets'),
          state: {
            get: () => deps.appSettings.get('ninebrains.factoryState'),
            set: (next) => deps.appSettings.update('ninebrains.factoryState', next),
          },
          freeDiskGb: async () => {
            const disk = await statfs(userDataDir);
            return (disk.bavail * disk.bsize) / 1e9;
          },
          // `baseCi` is bound below, once the landing sync exists.
        }),
        confirmPresence: (reason: string) => confirmPresence(reason),
        resumeWithHost: readiness.resumeWithHost,
        onResume: readiness.onResume,
        priceOf: (profileId: string) => factoryProfiles.get(profileId)?.price,
      }
    : undefined;

  const brainService = new BrainService({
    ...(factory ? { factory } : {}),
    brain,
    endpoint,
    userDataDir,
    brainMcp: { execPath: process.execPath, binPath: resolveBrainMcpBin(app.getAppPath()) },
    brainCliBin: resolveBrainMcpBin(app.getAppPath(), 'brain-cli'),
    lanes: brainLanes,
    sessions: {
      projects: createProjectsPort(deps),
      tasks: createTasksPort(deps),
      conversations: createConversationsPort(deps),
      persistence: createMementoBrainSessionsPersistence({
        getClient: deps.getMementosRuntimeClient,
        scope: deps.scope,
      }),
      newId: () => randomUUID(),
      onError,
    },
    supervisor,
    packs,
    ...(jobWorktrees ? { jobWorktrees: { ...jobWorktrees, slotDir: defaultSlotDir() } } : {}),
    // The gates below own `verifying` jobs.
    verification: 'external',
    routing: { prepare: (lane) => routing.prepareLaunch(lane) },
    onError,
  });
  // T47: the same live setting read `routing` and the reviewer route use, so a lane's
  // client-side check (LaneService.createLane/setLaneRouting) can't accept an authProfileId that
  // prepareLaunch would then refuse at launch time.
  // M5: the operator's CLI reaches the controls the Brain drawer used to own. The
  // host half must be attached before the handshake is published, so no CLI can
  // read a token for an endpoint that would answer UNAVAILABLE.
  endpoint.attachHost(createBrainHostOps(brainService));
  const handshakeFile = endpoint.publishCliHandshake();
  if (handshakeFile) deps.logger.info('brain: CLI handshake published', { file: handshakeFile });

  lanes = createLaneService(
    { ...deps, modelProfilesEnabled: profilesEnabled },
    brainService.laneBrainPort()
  );
  brainService.start();
  // SEC-30: the app menu and tray STOP call the Brain in main, never through the renderer.
  deps.scope.add(registerAgentStopControls(brainStopControls(brainService)));

  const previewUrlOf = async (projectId: string, taskId: string) => {
    const [row] = await deps.db
      .select({ workspaceId: tasks.workspaceId })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (!row?.workspaceId) return undefined;
    const listed = await deps.previewServers.listForWorkspace({
      projectId,
      workspaceId: row.workspaceId,
    });
    if (!listed.success) return undefined;
    for (const server of listed.data) {
      const url = previewServerUrl(server);
      if (url) return url;
    }
    return undefined;
  };

  // Which CLIs are installed, for the reviewer route. Resolved once at boot.
  const installed = new Set<ExecProvider>();
  for (const provider of ['claude', 'codex'] as const) {
    void deps.hostDependencies.resolver
      .resolve({ id: provider })
      .then((resolved) => resolved.success && installed.add(provider))
      .catch(() => undefined);
  }

  // Every lookup below goes through lane state in main, never the job record (SEC-18).
  const laneOfJob = (jobId: string) => {
    const laneId = brain.store.getJob(jobId)?.laneId;
    return laneId ? lanes?.getLane(laneId) : undefined;
  };

  // Software factory (K-02): squash, scan, push and draft PR after the gates.
  const landingGit = {
    dir: join(userDataDir, 'ninebrains', 'landing'),
    remoteUrlOf: (repo: string) => `https://github.com/${repo}.git`,
  };
  const landing = gateRoot
    ? createFactoryLanding({
        brain,
        git: landingGit,
        workerHead: (worktreePath) => readLaneHead(worktreePath),
        checkout: (repoPath, use, commit) =>
          prepareReviewCheckout({
            worktreePath: repoPath,
            commit,
            mirrorWorkingTree: false,
            selfContained: true,
            root: use === 'gate' ? gateRoot.path : checkoutRoot,
          }),
        // Network for installs. It only ever runs the base commit's scripts on the base's files.
        runSetup: limitShellCommands(
          createRunCommand({
            allowedRoots: () => [gateRoot.path],
            ninebrainsDataDir: join(userDataDir, 'ninebrains'),
            userDataDir,
            siblingWorktrees: () => laneWorktrees(),
            deniedPaths: () => [checkoutRoot],
            projectSettings: () => ({ allowNetwork: true }),
          }),
          gateCommandSlots()
        ),
        builderToken: deps.builderToken,
        heldSecrets: () => encryptedAppSecretsStore.listSecretValues(),
      })
    : undefined;

  // Software factory (K-03): follow the PR until it is merged or closed. Dark with `landing`.
  let landingSync: LandingSync | undefined;
  if (landing) {
    landingSync = createLandingSync({
      brain,
      git: landingGit,
      builderToken: deps.builderToken,
      workerObjects: async (jobId) => {
        const path = await jobWorktrees?.reopen(jobId);
        if (!path) throw new Error(`Job ${jobId} has no worktree.`);
        return (await readLaneHead(path)).objects;
      },
      pullRequests: deps.pullRequests,
      onError,
    });
    if (factory) factory.gate.baseCi = landingSync.baseCi;
  }

  const gates = createGatesServices({
    factory: landing,
    brain,
    rigor,
    userDataDir,
    lanes: {
      async resolve(laneId): Promise<GateLaneTarget | undefined> {
        // A factory job's gates run in its own worktree, not its lane slot's.
        const factory = jobWorktrees?.onLane(laneId);
        if (factory) return { laneId, ...factory };
        const lane = lanes?.getLane(laneId);
        const worktreePath = lanes?.worktreePathOf(laneId);
        if (!lane || !worktreePath) return undefined;
        const previewUrl = await previewUrlOf(lane.projectId, lane.taskId).catch(
          (error: unknown) => {
            onError('gates: preview lookup failed', error);
            return undefined;
          }
        );
        return {
          laneId,
          projectId: lane.projectId,
          worktreePath,
          browserId: lane.browserId,
          previewUrl,
        };
      },
    },
    capabilities: {
      // #158: tests-gate commands across all jobs share a limit, so verifying lanes don't all run
      // the test suite side by side.
      runCommand: limitShellCommands(
        createRunCommand({
          allowedRoots: () => [
            ...laneWorktrees(),
            checkoutRoot,
            ...(gateRoot ? [gateRoot.path] : []),
          ],
          ninebrainsDataDir: join(userDataDir, 'ninebrains'),
          userDataDir,
          siblingWorktrees: (cwd) => laneWorktrees().filter((root) => !isInside(cwd, root)),
          deniedPaths: () => [checkoutRoot],
          // SEC-08: allowNetwork/allowUnsandboxed come only from Settings → Gates (project prefs),
          // never from a job or worktree file. A cwd outside every lane worktree (e.g. a review
          // checkout) gets neither.
          projectSettings: (cwd) => {
            const lane = laneInfos().find(
              (info) => info.worktreePath && isInside(cwd, info.worktreePath)
            );
            return lane ? rigor.testsGateSettingsFor(lane.projectId) : {};
          },
        }),
        gateCommandSlots()
      ),
      spawnReviewer: createSpawnReviewer({
        supervisor,
        route: (purpose) =>
          routeReviewer(purpose, {
            installed,
            // T47: the same closure `routing.agentCliStatus()` reads (above) — profiles off (the
            // common default) hides and ignores the reviewer pin setting: reviewers always run
            // on the subscription then, whatever it holds.
            reviewerProfileId,
            prepareReviewerRoute: (profileId) => routing.prepareReviewerRoute(profileId),
          }),
        checkoutRoot,
        laneWorktrees,
        // A failed budget write is reported, not turned into a failed review.
        onSpend: (jobId, profileId, result) =>
          brainService
            .recordRunSpend(jobId, profileId, result)
            .catch((error: unknown) => onError('factory: reviewer spend not recorded', error)),
      }),
      prepareReviewCheckout: createPrepareReviewCheckout({
        worktreeForJob: (job) => {
          const own = jobWorktrees?.pathOf(job.id);
          if (own) return own;
          const lane = laneOfJob(job.id);
          const worktree = lane ? lanes?.worktreePathOf(lane.laneId) : null;
          if (!worktree) throw new Error(`Job ${job.id} has no lane worktree to review.`);
          return worktree;
        },
        root: checkoutRoot,
      }),
      fetchText: createFetchText(),
    },
    screenshots: createElectronCdpGateHost(),
    extraGates: () => packs.createGates(),
    notifications: { publish: (input) => deps.notifications().publish(input) },
    resolveNotificationTarget: async (job) => {
      const lane = laneOfJob(job.id);
      return lane
        ? {
            kind: 'task',
            projectId: lane.projectId,
            taskId: lane.taskId,
            conversationId: lane.conversationId,
          }
        : undefined;
    },
    onError,
  });
  await gates.start();

  const planner = createPlannerService({
    canvasStore: createMementoCanvasStore(
      createMementoRowPort({ getClient: deps.getMementosRuntimeClient, scope: deps.scope })
    ),
    planTarget: createBrainPlanTarget(brain),
  });

  deps.scope.add(async () => {
    gates.dispose();
    await brainService.dispose();
    opened.close();
  });

  const laneService = lanes;
  return {
    lanes: laneService,
    brain: brainService,
    packs,
    planner,
    gates: { ...gates.verification, ...createProjectPrefsService(gates.rigor) },
    routing,
    landing,
    factoryGate: factory?.gate,
    startFactory(intake, hostPause) {
      if (!landingSync) return;
      readiness.bind({ intake, landing: landingSync, hostPause });
      deps.scope.add(landingSync.start());
    },
    resolveLaneLaunch: (conversationId, upstream) =>
      brainService.resolveSessionLaunch(conversationId, upstream) ??
      laneService.resolveLaneLaunch(conversationId, upstream),
  };
}

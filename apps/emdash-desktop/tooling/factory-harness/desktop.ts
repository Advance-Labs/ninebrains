/**
 * The stage A harness: a desktop main process in temp dirs. Real from the fake CLI's hook command
 * to the Mission Control rows and the OS notification: the TUI agents runtime and its hook server,
 * the status bridge and service, the app database, the notification service and E-05's local
 * signals. The renderer is `buildMissionRows` over a mirror of the conversation events.
 *
 * Not real: `rows()` hands E-05's signals to `buildMissionRows` itself. The product has no
 * subscription from `escalationsContract.localSignals` to the renderer's `localSignals` maps, so
 * stall state in these rows does not show that the app's rows have it. Once V-01 or E-05 adds
 * that function, drive it here over the wire contract and delete the mapping.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { tuiAgentsContract } from '@emdash/core/runtimes/tui-agents/api';
import { TuiAgentsRuntime } from '@emdash/core/runtimes/tui-agents/node';
import type {
  AgentPluginHost,
  ResolvedTuiProvider,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { createMemorySessionIntentStore } from '@emdash/core/services/session-intents/api';
import { pluginRegistry } from '@emdash/plugins/agents';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import { defineContract } from '@emdash/wire/rpc';
import { peek } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { vi } from 'vitest';
import { localFleetInput } from '@core/features/escalations/api/schemas';
import {
  buildMissionRows,
  groupRows,
  type MissionConversation,
  type MissionJob,
  type MissionRow,
  type RowMemory,
} from '@core/features/mission-control/browser/rows';
import * as schema from '@core/services/app-db/node/schema';
import type { AppNotification } from '@core/services/notifications/api/schemas';
import { createNotificationService } from '@core/services/notifications/node/notification-service-instance';
import { createLocalSignals } from '@main/bootstrap/boot/ninebrains/create-local-signals';
import {
  agentStatusService,
  setAgentStatusConversationEventPublisher,
} from '@main/core/agent-status/agent-status-service';
import { tuiAgentStatusBridge } from '@main/core/agent-status/tui-agent-status-bridge';
import { initializeDatabase } from '@main/db/initialize';
import { resetAppDbForTests, setAppDb } from '@main/db/instance';
import { FakeClaude } from './fake-claude';

type HostState = {
  missionControl: boolean;
  appFocused: boolean;
  resumeHandlers: Set<() => void>;
};
const host = () => (globalThis as unknown as { __factoryHarness: HostState }).__factoryHarness;

const PROJECT_ID = 'project-1';
const MINUTE = 60_000;

export type Session = FakeClaude & { conversationId: string; taskId: string };

export type Desktop = Awaited<ReturnType<typeof startDesktop>>;

export async function startDesktop(options: { missionControl?: boolean } = {}) {
  // Only the clock is fake: hooks, processes and the wire need real I/O and timers.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  host().missionControl = options.missionControl ?? true;
  host().appFocused = false;

  const root = await mkdtemp(join(tmpdir(), 'nb-factory-'));
  vi.stubEnv('EMDASH_DB_FILE', join(root, 'emdash.db'));
  // The stall probe lists tmux panes: never the developer's own tmux server.
  vi.stubEnv('TMUX_TMPDIR', root);
  const configDir = join(root, 'claude');

  const sqlite = new Database(process.env.EMDASH_DB_FILE!);
  await initializeDatabase(sqlite);
  const db = drizzle(sqlite, { schema });
  resetAppDbForTests();
  setAppDb({ db, sqlite, close: () => sqlite.close() });
  await db.insert(schema.projects).values({ id: PROJECT_ID, name: 'harness' });

  // The renderer's conversation stores, fed like `ConversationManagerStore` feeds them.
  const conversations = new Map<string, { taskId: string; data: MissionConversation }>();
  setAgentStatusConversationEventPublisher((event) => {
    if (event.type !== 'agent-status-changed') return;
    const conversation = conversations.get(event.conversationId)?.data;
    if (!conversation) return;
    conversation.status = event.status;
    conversation.seen = event.seen;
    conversation.notificationType =
      event.status === 'awaiting-input' ? (event.notificationType ?? null) : null;
  });

  // The local TUI agents runtime, with the real Claude plugin and a PTY that is a silent process.
  const claude = pluginRegistry.get('claude')!;
  const spawned: Array<{ env: Record<string, string>; child: ChildProcess }> = [];
  const agentHost = {
    homeDir: root,
    get: () => ({
      capabilities: claude.capabilities,
      behavior: { hooks: claude.behavior.hooks },
    }),
    resolveTuiProvider: (): ResolvedTuiProvider => ({
      name: 'Claude Code',
      prompt: { kind: 'argv' },
      hooks: claude.capabilities.hooks,
      parseHookEvent: claude.behavior.hooks!.parseHookEvent,
      buildCommand: () => ({ command: 'claude', args: [], env: {} }),
    }),
    configRootContext: async () => ({
      env: { CLAUDE_CONFIG_DIR: configDir },
      homeDir: root,
      platform: process.platform === 'darwin' ? 'macos' : 'linux',
    }),
    buildPromptCommand: async () => ok({ command: 'claude', args: [], env: {} }),
  } as unknown as AgentPluginHost;

  const runtime = new TuiAgentsRuntime({
    agentHost,
    env: async () => ({ PATH: process.env.PATH!, SHELL: '/bin/sh' }),
    exec: {
      root: '',
      supportsLocalSpawn: true,
      exec: async () => ({ stdout: '', stderr: '' }),
      execStreaming: async () => ({ exitCode: 0 }),
      dispose: () => {},
    },
    spawner: {
      spawn(spec) {
        const child = spawn('sleep', ['600'], { stdio: 'ignore' });
        spawned.push({ env: spec.env as Record<string, string>, child });
        return {
          write: () => {},
          resize: () => {},
          kill: () => void child.kill(),
          onData: () => {},
          onExit: () => {},
          getPid: () => child.pid!,
        };
      },
    },
    intents: createMemorySessionIntentStore(),
    logger: noopLogger,
  });
  const wire = createTestWire(
    defineContract({
      agentStates: tuiAgentsContract.agentStates,
      sessions: tuiAgentsContract.sessions,
    }),
    { agentStates: runtime.agentStatesLiveModel, sessions: runtime.sessionsLiveModel }
  );
  tuiAgentStatusBridge.initialize({
    runtimes: { client: async () => ok({ tuiAgents: wire.client }) } as never,
    onLocalWorkerStateChanged: () => () => {},
    loadActiveConversationIds: async () => [],
  });
  await tuiAgentStatusBridge.attachHost(LOCAL_HOST_REF);

  /** OS notifications as delivered, after routing and batching. */
  const delivered: AppNotification[] = [];
  const notifications = createNotificationService({
    db,
    settings: {
      get: async () => ({
        enabled: true,
        sound: true,
        osNotifications: true,
        soundFocusMode: 'unfocused' as const,
        customSoundPath: '',
      }),
    },
    resolveProviderName: () => 'Claude Code',
    isAppFocused: () => host().appFocused,
    onAgentEvent: (handler) => agentStatusService.on('agent:event', handler),
    createSystemSink: () => ({
      id: 'system',
      deliver: (batch) => void delivered.push(batch.notification),
    }),
  });
  await notifications.initialize();
  const publish = vi.spyOn(notifications, 'publish');

  const scope = createScope({ label: 'factory-harness' });
  const signals = host().missionControl
    ? createLocalSignals({
        db,
        scope,
        ninebrains: {
          brain: { brain: { listJobs: () => [] } },
          lanes: { getLane: () => undefined },
        } as never,
        publish: (notification) => void notifications.publish(notification),
      })
    : undefined;
  // The first pass only records what was waiting before the app started.
  await signals?.tick();

  const jobs: MissionJob[] = [];
  const memory: RowMemory = new Map();

  const rows = (): MissionRow[] => {
    const local = signals ? peekSignals() : {};
    const inputs = Object.entries(local).map(
      ([taskId, signal]) => [taskId, localFleetInput(signal)] as const
    );
    return buildMissionRows(
      {
        tasks: [...conversations.values()].map(({ taskId, data }) => ({
          id: taskId,
          projectId: PROJECT_ID,
          name: taskId,
          conversations: [data],
        })),
        jobs,
        stalls: new Map(inputs.flatMap(([id, i]) => (i.stall ? [[id, i.stall] as const] : []))),
        escalations: new Map(inputs.map(([id, i]) => [id, i.escalations])),
        loaded: true,
      },
      memory,
      Date.now()
    );
  };
  const peekSignals = () => peek(signals!.tasks);

  return {
    db,
    jobs,
    delivered,
    conversations,
    rows,
    signals,
    /** Every notification raised, before routing. */
    published: () => publish.mock.calls.map(([n]) => n),
    row(taskId: string): MissionRow {
      const row = rows().find((r) => r.id === taskId);
      if (!row) throw new Error(`No row for ${taskId}`);
      return row;
    },
    groups: () => groupRows(rows()),

    /** An attended Claude TUI session in its own task, started through the runtime. */
    async startSession(name: string): Promise<Session> {
      const conversationId = `conversation-${name}`;
      await db
        .insert(schema.tasks)
        .values({ id: name, projectId: PROJECT_ID, name, status: 'in_progress' });
      await db.insert(schema.conversations).values({
        id: conversationId,
        projectId: PROJECT_ID,
        taskId: name,
        title: name,
        provider: 'claude',
      });
      conversations.set(conversationId, {
        taskId: name,
        data: {
          id: conversationId,
          status: 'idle',
          seen: true,
          notificationType: null,
          isAcp: false,
          lastInteractedAt: null,
        },
      });
      const started = await runtime.startSession({
        conversationId,
        providerId: 'claude',
        cwd: root,
        sessionId: null,
        model: null,
        cols: 120,
        rows: 30,
      });
      if (!started.success) throw new Error(JSON.stringify(started.error));
      return Object.assign(new FakeClaude(configDir, spawned.at(-1)!.env), {
        conversationId,
        taskId: name,
      });
    },

    /** Waits until the hook has travelled to the renderer mirror. */
    async status(session: Session, status: MissionConversation['status']): Promise<void> {
      await vi.waitFor(() => {
        const current = conversations.get(session.conversationId)!.data.status;
        if (current !== status) throw new Error(`${session.taskId} is ${current}, not ${status}`);
      });
    },

    /** Lucas opens a task: it is focused and its finished turn counts as seen. */
    async open(session: Session): Promise<void> {
      host().appFocused = true;
      signals?.setFocusedTask(session.taskId);
      conversations.get(session.conversationId)!.data.seen = true;
      await db
        .update(schema.conversations)
        .set({ agentStatusSeen: 1 })
        .where(eq(schema.conversations.id, session.conversationId));
    },

    leave(): void {
      host().appFocused = false;
      signals?.setFocusedTask(null);
    },

    /** Awake time passes, with a signals pass every 30 s. */
    async run(minutes: number): Promise<void> {
      for (let step = 0; step < minutes * 2; step++) {
        vi.setSystemTime(Date.now() + MINUTE / 2);
        await signals?.tick();
      }
    },

    /** The Mac sleeps: the clock jumps and Electron reports the resume. */
    async sleep(minutes: number): Promise<void> {
      vi.setSystemTime(Date.now() + minutes * MINUTE);
      for (const resume of host().resumeHandlers) resume();
      await signals?.tick();
    },

    async stop(): Promise<void> {
      await scope.dispose();
      notifications.dispose();
      tuiAgentStatusBridge.dispose();
      await runtime.dispose();
      for (const { child } of spawned) child.kill();
      await wire.dispose();
      await agentStatusService.dispose();
      setAgentStatusConversationEventPublisher(() => {});
      resetAppDbForTests();
      sqlite.close();
      await rm(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
      vi.useRealTimers();
    },
  };
}

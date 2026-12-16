import type { GitCredentialsSessionSpec } from '@emdash/core/primitives/git-credentials/api';
import { sshConnectionIdOf, type HostRef } from '@emdash/core/primitives/host/api';
import type { HostFileRef } from '@emdash/core/primitives/path/api';
import type { SessionViewer } from '@emdash/core/primitives/session-control/api';
import type {
  TerminalShellAvailability,
  TerminalShellId,
} from '@emdash/core/primitives/terminal-shell/api';
import { terminalSessionKey } from '@emdash/core/runtimes/terminals/api';
import { err, ok, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { type LiveSource } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { GitCredentialsService } from '@core/features/github/api/node/services/git-credentials-service';
import type { ProjectAttachmentError } from '@core/features/projects/api';
import {
  requireAttachedProjectOrThrow,
  withAttachedProject,
} from '@core/features/projects/api/node/attached-project';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import {
  writeSharedFirst,
  type SharedCatalogResolver,
} from '@core/features/projects/api/node/shared-catalog';
import type { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import {
  terminalsContract,
  type TerminalCreateResult,
  type TerminalHydrateResult,
  type TerminalRuntimeKey,
  type TerminalSliceContextError,
} from '@core/features/terminals/api';
import {
  throwTerminalsRuntimeResolveError,
  type TerminalsHostRuntimesClient as HostRuntimesClient,
  type TerminalsRuntimeError as TerminalError,
  type TerminalsRuntimeBroker,
  type TerminalsRuntimeKey as TerminalKey,
  type TerminalsRuntimeResolveError as RuntimeResolveError,
  type TerminalsWorkspaceIdentity as WorkspaceIdentity,
  type TerminalsWorkspaceIdentityResolver,
} from '@core/features/terminals/api/runtime-adapter';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { makePtySessionId, parsePtySessionId } from '@core/primitives/pty/api';
import type { SharedHostWriteError } from '@core/primitives/shared-host/api';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import { lifecycleScriptNodeIdFromTerminalId, type Terminal } from '@core/primitives/terminals/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks, terminals } from '@core/services/app-db/node/schema';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import type { AppSettingsService } from '@core/services/settings/node';
import { terminalWireEvents } from './event-host';

export type CreateTerminalsWireControllerOptions = Readonly<{
  db: AppDb;
  catalogs: Pick<SharedCatalogResolver, 'forProject'>;
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>;
  runtimes: TerminalsRuntimeBroker;
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>;
  settings: Pick<AppSettingsService, 'get'>;
  workspaceIdentity: TerminalsWorkspaceIdentityResolver;
  logger: Logger;
  telemetry: TelemetryService;
  terminalShell: {
    getColorEnv(): Promise<Record<string, string>>;
  };
  /**
   * Per-session git credential behavior from the project's "agent git
   * credentials" setting (spec: github-git-settings §4), applied through the
   * blessed terminal-env construction in the terminals runtime.
   */
  resolveSessionGitCredentials: GitCredentialsService['resolveSessionSpec'];
}>;

type TerminalContext = Readonly<{
  identity: WorkspaceIdentity;
  workspace: HostFileRef;
  key: TerminalKey;
  tmuxEnabled: boolean;
  tmuxHistoryLimit?: number;
  shellSetup?: string;
  taskEnvVars: Record<string, string>;
  gitCredentials?: GitCredentialsSessionSpec;
}>;
type TerminalControllerError =
  | TerminalError
  | RuntimeResolveError
  | ProjectAttachmentError
  | TerminalSliceContextError
  | SharedHostWriteError;

const DEFAULT_TERMINAL_SIZE = { cols: 80, rows: 24 };

export function createTerminalsWireController(
  options: CreateTerminalsWireControllerOptions
): Controller {
  return createController(terminalsContract, {
    events: terminalWireEvents,
    list: (input) => listTerminals(options, input),
    create: (input) => createTerminal(options, input),
    delete: (input) => deleteTerminal(options, input),
    rename: (input) => renameTerminal(options, input),
    hydrate: (input) => hydrateTerminal(options, input),
    getShellAvailability: (input) => getShellAvailability(options, input),
    output: async (key) =>
      resolveRuntimeSource(options, key.workspaceId, (client, identity) =>
        client.terminals.output.handle(toTerminalKey(identity, key.terminalId)).asLiveSource()
      ),
    sendInput: (input, meta) =>
      withTerminalRuntime(options, input, (client, key) =>
        client.sendInput({ key, data: input.data }, callOptions(meta))
      ),
    resize: (input, meta) =>
      withTerminalRuntime(options, input, (client, key) =>
        client.resize(
          { key, cols: input.cols, rows: input.rows, viewer: input.viewer },
          callOptions(meta)
        )
      ),
    takeControl: (input, meta) =>
      withTerminalRuntime(options, input, (client, key) =>
        client.takeControl(
          { key, cols: input.cols, rows: input.rows, viewer: input.viewer },
          callOptions(meta)
        )
      ),
    uploadImage: (input, file, meta) =>
      withTerminalRuntime(options, input, (client, key) =>
        client.uploadImage({ key }, file, callOptions(meta))
      ),
    sessions: forwardLiveModel(terminalsContract.sessions, (key, name) =>
      resolveRuntimeSource(options, key.workspaceId, (client) =>
        client.terminals.sessions.state(undefined, name).asLiveSource()
      )
    ),
    kill: (input, meta) =>
      withTerminalRuntime(options, input, (client, key) => client.kill({ key }, callOptions(meta))),
  });
}

async function listTerminals(
  options: CreateTerminalsWireControllerOptions,
  {
    projectId,
    taskId,
  }: {
    projectId: string;
    taskId: string;
  }
): Promise<Result<Terminal[], TerminalControllerError>> {
  const rows = await options.db
    .select()
    .from(terminals)
    .where(and(eq(terminals.projectId, projectId), eq(terminals.taskId, taskId)));
  return ok(rows.map(mapTerminalRowToTerminal));
}

async function createTerminal(
  options: CreateTerminalsWireControllerOptions,
  input: {
    id: string;
    projectId: string;
    taskId: string;
    name: string;
    shell?: TerminalShellId;
    initialSize?: { cols: number; rows: number };
    viewer?: SessionViewer;
  }
): Promise<Result<TerminalCreateResult, TerminalControllerError>> {
  const shell = input.shell ?? (await options.settings.get('terminal')).defaultShell;
  const catalog = await options.catalogs.forProject(input.projectId);
  if (!catalog.success) return catalog;
  if (catalog.data) {
    const shared = await catalog.data.createTerminal({
      id: input.id,
      createdAt: Date.now(),
      projectId: input.projectId,
      taskId: input.taskId,
      name: input.name,
      shellId: shell,
    });
    if (!shared.success) return shared;
  }
  const discard = async () => {
    await options.db.delete(terminals).where(eq(terminals.id, input.id)).execute();
    await catalog.data?.remove('terminal', input.id);
  };

  const insert = options.db.insert(terminals).values({
    id: input.id,
    projectId: input.projectId,
    taskId: input.taskId,
    name: input.name,
    shellId: shell,
    ssh: 0,
    updatedAt: sql`CURRENT_TIMESTAMP`,
  });
  let terminal: Terminal;
  try {
    // The host's copy of a shared terminal can be mirrored here before this insert runs.
    const [row] = await (
      catalog.data
        ? insert.onConflictDoUpdate({
            target: terminals.id,
            set: { updatedAt: sql`CURRENT_TIMESTAMP` },
          })
        : insert
    ).returning();
    terminal = mapTerminalRowToTerminal(row);
  } catch (error) {
    if (catalog.data) await discard();
    throw error;
  }
  const hydrated = await startRuntimeTerminal(options, terminal, input.initialSize, input.viewer);
  if (!hydrated.success) {
    await discard();
    return hydrated;
  }

  options.telemetry.capture('terminal_created', {
    terminal_id: input.id,
    project_id: input.projectId,
    task_id: input.taskId,
  });
  return ok({ terminal, ...hydrated.data });
}

async function deleteTerminal(
  options: CreateTerminalsWireControllerOptions,
  {
    projectId,
    taskId,
    terminalId,
  }: {
    projectId: string;
    taskId: string;
    terminalId: string;
  }
): Promise<Result<void, TerminalControllerError>> {
  const workspaceId = await resolveWorkspaceIdForTask(options.db, projectId, taskId);
  const shared = await writeSharedFirst(options.catalogs, projectId, (catalog) =>
    catalog.remove('terminal', terminalId)
  );
  if (!shared.success) return shared;
  await options.db
    .delete(terminals)
    .where(
      and(
        eq(terminals.id, terminalId),
        eq(terminals.projectId, projectId),
        eq(terminals.taskId, taskId)
      )
    );

  if (workspaceId) {
    await withTerminalRuntime(
      options,
      {
        workspaceId,
        terminalId: makePtySessionId(projectId, taskId, terminalId),
      },
      (client, key) => client.kill({ key })
    ).catch(() => {});
  }

  options.telemetry.capture('terminal_deleted', {
    terminal_id: terminalId,
    project_id: projectId,
    task_id: taskId,
  });
  return ok(undefined);
}

async function renameTerminal(
  options: CreateTerminalsWireControllerOptions,
  input: {
    terminalId: string;
    name: string;
  }
): Promise<Result<void, TerminalControllerError>> {
  const [row] = await options.db
    .select({ projectId: terminals.projectId })
    .from(terminals)
    .where(eq(terminals.id, input.terminalId))
    .limit(1);
  if (row) {
    const shared = await writeSharedFirst(options.catalogs, row.projectId, (catalog) =>
      catalog.updateTerminal(input.terminalId, { name: input.name })
    );
    if (!shared.success) return shared;
  }
  await options.db
    .update(terminals)
    .set({ name: input.name, updatedAt: sql`CURRENT_TIMESTAMP` })
    .where(eq(terminals.id, input.terminalId));
  return ok(undefined);
}

async function hydrateTerminal(
  options: CreateTerminalsWireControllerOptions,
  input: {
    projectId: string;
    taskId: string;
    terminalId: string;
    initialSize?: { cols: number; rows: number };
    viewer?: SessionViewer;
  }
): Promise<Result<TerminalHydrateResult, TerminalControllerError>> {
  const [row] = await options.db
    .select()
    .from(terminals)
    .where(
      and(
        eq(terminals.id, input.terminalId),
        eq(terminals.projectId, input.projectId),
        eq(terminals.taskId, input.taskId)
      )
    )
    .limit(1);
  if (!row) return err(terminalError('missing-terminal', `Terminal ${input.terminalId} not found`));
  return startRuntimeTerminal(
    options,
    mapTerminalRowToTerminal(row),
    input.initialSize,
    input.viewer
  );
}

async function getShellAvailability(
  options: CreateTerminalsWireControllerOptions,
  input: { host: HostRef }
): Promise<Result<TerminalShellAvailability[], TerminalControllerError>> {
  const runtime = await options.runtimes.client(input.host);
  if (!runtime.success) return err(runtime.error);
  return runtime.data.terminals.getShellAvailability(undefined);
}

async function startRuntimeTerminal(
  options: CreateTerminalsWireControllerOptions,
  terminal: Terminal,
  initialSize: { cols: number; rows: number } = DEFAULT_TERMINAL_SIZE,
  viewer?: SessionViewer
): Promise<Result<TerminalHydrateResult, TerminalControllerError>> {
  const context = await resolveTerminalContext(options, terminal);
  if (!context.success) return context;

  const colorEnv = await options.terminalShell.getColorEnv();
  const result = await withWorkspaceRuntime(options, context.data.identity.workspaceId, (client) =>
    client.terminals.start({
      key: context.data.key,
      spec: {
        cwd: context.data.identity.path,
        shellIntent: terminal.shellId,
        shellSetup: context.data.shellSetup,
        tmux: context.data.tmuxEnabled,
        tmuxHistoryLimit: context.data.tmuxHistoryLimit,
        env: {
          ...context.data.taskEnvVars,
          ...colorEnv,
        },
        gitCredentials: context.data.gitCredentials,
        cols: initialSize.cols,
        rows: initialSize.rows,
      },
      viewer,
    })
  );
  if (!result.success) return result;
  return ok({
    key: {
      workspaceId: context.data.identity.workspaceId,
      terminalId: context.data.key.id,
    },
    sessionKey: terminalSessionKey(context.data.key),
  });
}

async function resolveTerminalContext(
  options: CreateTerminalsWireControllerOptions,
  terminal: Terminal
): Promise<Result<TerminalContext, TerminalControllerError>> {
  const launchContext = await options.sessionLaunchContexts.resolve({
    projectId: terminal.projectId,
    taskId: terminal.taskId,
  });
  if (!launchContext.success) return launchContext;

  const identity = launchContext.data.workspace;
  const gitCredentials = await options.resolveSessionGitCredentials({
    projectId: terminal.projectId,
    host: identity.host,
  });
  return ok({
    identity,
    workspace: workspaceRef(identity),
    key: toTerminalKey(
      identity,
      makePtySessionId(terminal.projectId, terminal.taskId, terminal.id)
    ),
    tmuxEnabled: launchContext.data.tmux,
    tmuxHistoryLimit: launchContext.data.tmuxHistoryLimit,
    shellSetup: launchContext.data.shellSetup,
    taskEnvVars: launchContext.data.env,
    gitCredentials,
  });
}

async function withTerminalRuntime<T, E>(
  options: CreateTerminalsWireControllerOptions,
  input: TerminalRuntimeKey,
  work: (client: HostRuntimesClient['terminals'], key: TerminalKey) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError | ProjectAttachmentError>> {
  return withWorkspaceRuntime(options, input.workspaceId, (client, identity) =>
    work(client.terminals, toTerminalKey(identity, input.terminalId))
  );
}

async function withWorkspaceRuntime<T, E>(
  options: CreateTerminalsWireControllerOptions,
  workspaceId: string,
  work: (client: HostRuntimesClient, identity: WorkspaceIdentity) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError | ProjectAttachmentError>> {
  const identity = await requireIdentity(options.workspaceIdentity.resolve(workspaceId));
  return withAttachedProject(options.projects, identity.projectId, async () => {
    const runtime = await options.runtimes.client(identity.host);
    if (!runtime.success) return err(runtime.error);
    return await work(runtime.data, identity);
  });
}

async function resolveRuntimeSource(
  options: CreateTerminalsWireControllerOptions,
  workspaceId: string,
  source: (client: HostRuntimesClient, identity: WorkspaceIdentity) => LiveSource
): Promise<LiveSource> {
  const identity = await requireIdentity(options.workspaceIdentity.resolve(workspaceId));
  requireAttachedProjectOrThrow(options.projects, identity.projectId);
  const runtime = await options.runtimes.client(identity.host);
  if (!runtime.success) throwTerminalsRuntimeResolveError(runtime.error);
  return source(runtime.data, identity);
}

async function resolveWorkspaceIdForTask(
  db: AppDb,
  projectId: string,
  taskId: string
): Promise<string | null> {
  const [row] = await db
    .select({ workspaceId: tasks.workspaceId })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId), isNull(tasks.deletedAt)))
    .limit(1);
  return row?.workspaceId ?? null;
}

async function requireIdentity(
  identityPromise: Promise<WorkspaceIdentity | null>
): Promise<WorkspaceIdentity> {
  const identity = await identityPromise;
  if (!identity) throw new Error('Terminal workspace identity was not found');
  return identity;
}

function workspaceRef(identity: WorkspaceIdentity): HostFileRef {
  return hostFileRefFromNativePath(identity.path, sshConnectionIdOf(identity.host));
}

function toTerminalKey(identity: WorkspaceIdentity, terminalId: string): TerminalKey {
  return {
    workspace: workspaceRef(identity),
    id: runtimeTerminalId(terminalId),
  };
}

function runtimeTerminalId(terminalId: string): string {
  const parsed = parsePtySessionId(terminalId);
  if (!parsed) return terminalId;
  return lifecycleScriptNodeIdFromTerminalId(parsed.leafId) ?? terminalId;
}

function mapTerminalRowToTerminal(row: typeof terminals.$inferSelect): Terminal {
  return {
    id: row.id,
    taskId: row.taskId,
    ssh: row.ssh === 1,
    projectId: row.projectId,
    shellId: row.shellId,
    name: row.name,
  };
}

function terminalError(
  type: TerminalSliceContextError['type'],
  message: string
): TerminalSliceContextError {
  return { type, message };
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}

import type { GitCredentialsSessionSpec } from '@emdash/core/primitives/git-credentials/api';
import { isLocalHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import type { TuiAgentStartInput } from '@emdash/core/runtimes/tui-agents/api';
import { and, eq } from 'drizzle-orm';
import { conversationRegistryTable as conversations } from '@core/features/conversations/api/node/registry';
import type {
  ConversationProvider,
  EnsureConversationSessionRequest,
  EnsureConversationSessionResult,
} from '@core/features/conversations/api/node/types';
import { pluginSkipArgs } from '@core/features/conversations/api/plugin-skip';
import {
  agentGitHubCliEnv,
  isNinebrainsProject,
  isNinebrainsRepo,
} from '@core/features/exec-runs/api/node/factory-credentials';
import type { TaskSessionLaunchContextSource } from '@core/features/tasks/api/node/task-session-launch-context';
import { FACTORY_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';
import type { Conversation } from '@core/primitives/conversations/api';
import { makePtySessionId } from '@core/primitives/pty/api';
import type { AppDb } from '@core/services/app-db/node/db';
import type { TuiAgentsRuntimeClient } from '@core/services/runtime-broker/api/clients';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const PROVIDER_SESSION_ID_REQUIRED_FOR_RESUME = new Set([
  'amp',
  'codex',
  'commandcode',
  'droid',
  'goose',
  'oh-my-pi',
  'pi',
  'prime-agent',
]);

export type TuiConversationProviderOptions = {
  host: HostRef;
  tuiAgents: TuiAgentsRuntimeClient;
  projectId: string;
  taskId: string;
  taskPath: string;
  launchContextSource: TaskSessionLaunchContextSource;
};

export type TuiConversationProviderDependencies = {
  db: AppDb;
  getProviderConfig(providerId: string): Promise<ProviderCustomConfig | undefined>;
  getTaskSettings(): Promise<{ autoTrustWorktrees: boolean }>;
  getTerminalColorEnv(): Promise<Record<string, string>>;
  /**
   * Per-session git credential behavior from the project's "agent git
   * credentials" setting (spec: github-git-settings §4); constructed into the
   * session env by the tui-agents runtime through the blessed builder.
   */
  resolveSessionGitCredentials(params: {
    projectId: string;
    host: HostRef;
    agent?: boolean;
  }): Promise<GitCredentialsSessionSpec | undefined>;
  /**
   * Ninebrains: H-05, every remote URL of the project's repository, read on the project's host.
   * Rejects when they cannot be read.
   */
  getProjectRemoteUrls(projectId: string): Promise<string[]>;
  /**
   * Ninebrains: per-lane launch overrides (extra CLI args and env), merged
   * after the provider config. `undefined` leaves the launch untouched.
   */
  resolveLaneLaunch?(
    conversationId: string,
    upstream: { extraArgs: readonly string[]; autoApprove: boolean; cwd: string }
  ):
    | {
        extraArgs: string[];
        providerVars: Record<string, string>;
        gitCredentials?: GitCredentialsSessionSpec;
      }
    | undefined;
};

function parseExtraArgs(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value.trim().split(/\s+/);
}

export class TuiConversationProvider implements ConversationProvider {
  private readonly projectId: string;
  private readonly taskId: string;
  private readonly taskPath: string;
  private readonly host: HostRef;
  private readonly tuiAgents: TuiAgentsRuntimeClient;
  private readonly launchContextSource: TaskSessionLaunchContextSource;

  constructor(
    options: TuiConversationProviderOptions,
    private readonly dependencies: TuiConversationProviderDependencies
  ) {
    this.projectId = options.projectId;
    this.taskId = options.taskId;
    this.taskPath = options.taskPath;
    this.host = options.host;
    this.tuiAgents = options.tuiAgents;
    this.launchContextSource = options.launchContextSource;
  }

  async ensureSession({
    conversation,
    mode,
    initialSize = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS },
    viewer,
    initialPrompt,
  }: EnsureConversationSessionRequest): Promise<EnsureConversationSessionResult> {
    const input = {
      ...(await this.buildStartInput(conversation, initialSize, mode, initialPrompt)),
      ...(viewer ? { viewer } : {}),
    };
    const agentSession = resolveAgentSession(conversation, mode);
    const result = agentSession.isResuming
      ? await this.tuiAgents.resume(input)
      : await this.tuiAgents.start(input);
    if (!result.success) {
      throw new Error(`TUI session failed to start: ${JSON.stringify(result.error)}`);
    }
    return { outcome: result.data.outcome };
  }

  async detachSession(_conversationId: string): Promise<void> {
    // Output subscriptions are passive; explicit control and workspace teardown own PTY lifetime.
  }

  async stopSession(conversationId: string): Promise<void> {
    await this.tuiAgents.stop({ conversationId });
  }

  async deleteSession(conversationId: string): Promise<void> {
    await this.tuiAgents.delete({ conversationId });
  }

  async destroyAll(): Promise<void> {
    const rows = await this.dependencies.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.taskId, this.taskId), eq(conversations.type, 'pty')));
    await Promise.all(rows.map((row) => this.stopSession(row.id)));
  }

  async detachAll(): Promise<void> {
    // Runtime leases are held by renderer output bindings; no provider-owned PTY to detach.
  }

  private async buildStartInput(
    conversation: Conversation,
    initialSize: { cols: number; rows: number },
    mode: 'start' | 'resume',
    initialPrompt: string | undefined
  ): Promise<TuiAgentStartInput> {
    const agentSession = resolveAgentSession(conversation, mode);
    const effectiveInitialPrompt =
      !agentSession.isResuming && mode === 'start' ? initialPrompt : undefined;
    const [providerConfig, taskSettings, colorEnv, launchContext, gitCredentials] =
      await Promise.all([
        this.dependencies.getProviderConfig(conversation.providerId),
        conversation.autoApprove === true
          ? Promise.resolve(undefined)
          : this.dependencies.getTaskSettings(),
        this.dependencies.getTerminalColorEnv(),
        this.launchContextSource.resolve(),
        this.dependencies.resolveSessionGitCredentials({
          projectId: this.projectId,
          host: this.host,
          // Ninebrains: H-05, recorded on the channel even with the factory off, because tmux
          // sessions outlive the release that turns it on.
          agent: true,
        }),
      ]);
    if (!launchContext.success) {
      throw new Error(`Could not resolve task session launch context: ${launchContext.error.type}`);
    }
    const trustWorkspace =
      conversation.autoApprove === true || taskSettings?.autoTrustWorktrees === true;
    const userExtraArgs = parseExtraArgs(providerConfig?.extraArgs);
    // Ninebrains: the Brain guards the full flag list and refuses auto-approve.
    const laneLaunch = this.dependencies.resolveLaneLaunch?.(conversation.id, {
      extraArgs: userExtraArgs,
      autoApprove: conversation.autoApprove ?? false,
      cwd: this.taskPath,
    });
    const providerVars = {
      ...(providerConfig?.env ?? {}),
      ...colorEnv,
      ...launchContext.data.env,
      ...laneLaunch?.providerVars,
    };
    // Ninebrains: H-05. A plain task in ninebrains loads no user, plugin or claude.ai MCP
    // server. Lanes get the same from their launch config.
    const noMcp =
      FACTORY_ENABLED &&
      !laneLaunch &&
      conversation.providerId === 'claude' &&
      (isLocalHostRef(this.host)
        ? isNinebrainsRepo(this.taskPath)
        : // The task path is on the other host, so the project's repository decides.
          await isNinebrainsProject(() => this.dependencies.getProjectRemoteUrls(this.projectId)));
    const sessionId = makePtySessionId(this.projectId, this.taskId, conversation.id);

    return {
      conversationId: conversation.id,
      providerId: conversation.providerId,
      cwd: this.taskPath,
      sessionId: agentSession.isResuming ? agentSession.sessionId : null,
      // Fresh spawns declare the emdash-chosen resume handle (resolveAgentSession falls
      // back to the conversation id), so the index learns it at spawn (spec §3.1).
      chosenSessionId: agentSession.isResuming ? null : agentSession.sessionId,
      model: conversation.model ?? null,
      initialPrompt: effectiveInitialPrompt,
      autoApprove: conversation.autoApprove ?? false,
      trustWorkspace,
      // Ninebrains: lanes bring their own guarded --settings; plain task sessions get the skip list.
      extraArgs: [
        ...userExtraArgs,
        ...(laneLaunch?.extraArgs ?? []),
        ...(noMcp ? ['--strict-mcp-config'] : []),
        ...(laneLaunch
          ? []
          : pluginSkipArgs(conversation.providerId, providerConfig?.skipPlugins, userExtraArgs)),
      ],
      providerVars: {
        ...providerVars,
        ...(FACTORY_ENABLED ? agentGitHubCliEnv(providerVars) : {}),
        ...(noMcp ? { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } : {}),
      },
      gitCredentials: laneLaunch?.gitCredentials ?? gitCredentials,
      cols: initialSize.cols,
      rows: initialSize.rows,
      shellSetup: launchContext.data.shellSetup,
      tmux: launchContext.data.tmux ? { identity: sessionId } : undefined,
    };
  }
}

function resolveAgentSession(
  conversation: Conversation,
  mode: 'start' | 'resume'
): { sessionId: string; isResuming: boolean } {
  const isResuming = mode === 'resume';
  const nativeSessionId = conversation.sessionId;
  const hasNativeSessionId = Boolean(nativeSessionId) && nativeSessionId !== conversation.id;
  if (PROVIDER_SESSION_ID_REQUIRED_FOR_RESUME.has(conversation.providerId) && isResuming) {
    if (hasNativeSessionId) return { sessionId: nativeSessionId!, isResuming: true };
    return { sessionId: conversation.id, isResuming: false };
  }
  if (isResuming && hasNativeSessionId) return { sessionId: nativeSessionId!, isResuming };
  return { sessionId: conversation.id, isResuming };
}

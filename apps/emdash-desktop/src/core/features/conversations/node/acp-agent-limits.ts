/**
 * Ninebrains: H-05 for Chat UI. With the factory on, an ACP session gets what an attended terminal
 * session of the same task gets (`tui-conversation-provider.ts`), and is refused when that cannot
 * be resolved here or applied by the runtime. The ACP runtime applies the result to the process it
 * starts, and starts none without it (`requireLimits`).
 */
import type { GitCredentialsSessionSpec } from '@emdash/core/primitives/git-credentials/api';
import { isLocalHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import type { AcpStartInputWire } from '@emdash/core/runtimes/acp/api/client';
import { validSkipPlugins } from '@core/features/conversations/api/plugin-skip';
import {
  agentGitHubCliEnv,
  isNinebrainsRepo,
} from '@core/features/exec-runs/api/node/factory-credentials';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';

export type AcpAgentLimitsDependencies = Readonly<{
  getProviderConfig?: (providerId: string) => Promise<ProviderCustomConfig | undefined>;
  resolveSessionGitCredentials?: (params: {
    projectId: string;
    host: HostRef;
    agent?: boolean;
  }) => Promise<GitCredentialsSessionSpec | undefined>;
}>;

const refuse = (reason: string): never => {
  throw new Error(`Chat UI is off while the factory is enabled: ${reason}`);
};

export async function resolveAcpAgentLimits(
  { getProviderConfig, resolveSessionGitCredentials }: AcpAgentLimitsDependencies,
  target: Readonly<{ projectId: string; host: HostRef; attendedTask?: boolean }>,
  input: AcpStartInputWire
): Promise<NonNullable<AcpStartInputWire['limits']>> {
  if (target.attendedTask !== true) refuse('this task belongs to an automation or a factory job');
  // The credential channel is on this computer, and an older host would drop the limits unseen.
  if (!isLocalHostRef(target.host)) refuse('its limits cannot be checked on another host');
  if (!getProviderConfig || !resolveSessionGitCredentials) {
    return refuse('its limits cannot be resolved');
  }

  const [config, gitCredentials] = await Promise.all([
    getProviderConfig(input.providerId),
    resolveSessionGitCredentials({ projectId: target.projectId, host: target.host, agent: true }),
  ]);
  // They may restrict the agent, and the ACP adapters take no CLI arguments.
  if (config?.extraArgs?.trim()) refuse('it cannot pass on the extra arguments of this agent');
  if (!gitCredentials || gitCredentials.mode === 'system') {
    return refuse('its git credentials cannot be limited');
  }

  const isClaude = input.providerId === 'claude';
  const noMcp = isClaude && isNinebrainsRepo(input.cwd);
  return {
    env: {
      ...agentGitHubCliEnv(input.env ?? {}),
      ...(noMcp ? { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } : {}),
    },
    gitCredentials,
    noMcp,
    skipPlugins: isClaude ? validSkipPlugins(config?.skipPlugins) : [],
  };
}

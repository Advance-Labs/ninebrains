import { createHash } from 'node:crypto';
import type { Client, McpCapabilities } from '@agentclientprotocol/sdk';
import { isErr, toSerializedError } from '@emdash/shared';
import { createResourceCache, type ResourceCache, type Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import type { Clock } from '@emdash/shared/scheduling';
import { applyGitCredentialsToEnv } from '#primitives/git-credentials/api';
import { nativePathIdentityKey } from '#primitives/path/api';
import { acpErr, type AcpSessionLimits } from '#runtimes/acp/api';
import type { AcpProcessHost } from '#runtimes/acp/api/transport';
import type {
  AcpAgentApi,
  AgentHostError,
  AgentPluginHost,
} from '#services/agent-plugins/api/plugins';
import {
  createAcpAgentConnection,
  type AcpConnectionError,
  type AcpSessionUpdateNormalizer,
} from './acp-agent-connection';

type AcpConnectionProcessHost = Pick<AcpProcessHost, 'spawn' | 'spawnTerminal'>;

export interface AcpConnectionContext {
  key: string;
  generation: number;
  providerId: string;
  cwd: string;
  env: Readonly<Record<string, string>>;
  normalize: AcpSessionUpdateNormalizer;
}

export interface AcpConnectionEntry extends AcpConnectionContext {
  agent: AcpAgentApi;
  supportsLoadSession: boolean;
  mcpCapabilities: Required<Pick<McpCapabilities, 'http' | 'sse'>>;
}

export type PooledAcpProcess = AcpConnectionEntry;

export interface CreateAcpConnectionSourceDeps {
  host: AcpConnectionProcessHost;
  agentHost: AgentPluginHost;
  requireLimits?: boolean;
  logger: Logger;
  clock?: Clock;
  idleTtlMs?: number;
  buildClient: (agent: AcpAgentApi, context: AcpConnectionContext) => Client;
  onClosed: (key: string, generation: number, exitCode: number | null) => void;
}

export interface AcpConnectionKey {
  providerId: string;
  cwd: string;
  env?: Record<string, string>;
  limits?: AcpSessionLimits;
}

export type AcpConnectionSource = ResourceCache<AcpConnectionKey, PooledAcpProcess>;

export function createAcpConnectionSource(
  deps: CreateAcpConnectionSourceDeps
): AcpConnectionSource {
  let nextGeneration = 0;
  const source = createResourceCache<AcpConnectionKey, PooledAcpProcess>({
    key: acpConnectionCacheKey,
    clock: deps.clock,
    idleTtlMs: deps.idleTtlMs,
    create: (key, scope) =>
      provisionAcpConnection(
        deps,
        key,
        ++nextGeneration,
        scope,
        (routeKey, generation, exitCode) => {
          void source.invalidate(key).catch((error: unknown) => {
            deps.logger.warn('AcpConnectionSource: failed to invalidate closed connection', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
          deps.onClosed(routeKey, generation, exitCode);
        }
      ),
    onError: (error, keyId) => {
      deps.logger.warn('AcpConnectionSource: provisioning failed', {
        key: keyId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
  return source;
}

export function makeAcpConnectionKey(providerId: string, cwd: string): string {
  return `${providerId}:${nativePathIdentityKey(cwd)}`;
}

export function acpConnectionCacheKey(key: AcpConnectionKey): string {
  const envFingerprint = createHash('sha256')
    .update(
      JSON.stringify(
        Object.entries(key.env ?? {}).sort(([left], [right]) => left.localeCompare(right))
      )
    )
    .digest('hex');
  const cacheKey = `${makeAcpConnectionKey(key.providerId, key.cwd)}:env:${envFingerprint}`;
  if (!key.limits) return cacheKey;
  // Ninebrains: a process is only shared between sessions with the same limits.
  const limits = createHash('sha256').update(JSON.stringify(key.limits)).digest('hex');
  return `${cacheKey}:limits:${limits}`;
}

export function isAcpConnectionError(error: unknown): error is AcpConnectionError {
  if (typeof error !== 'object' || error === null) return false;
  const type = (error as { type?: unknown }).type;
  return type === 'spawn_failed' || type === 'initialize_failed';
}

async function provisionAcpConnection(
  deps: CreateAcpConnectionSourceDeps,
  key: AcpConnectionKey,
  generation: number,
  scope: Scope,
  onClosed: CreateAcpConnectionSourceDeps['onClosed']
): Promise<PooledAcpProcess> {
  const binding = deps.agentHost.resolveAcp(key.providerId);
  if (!binding) {
    throw acpErr.spawnFailed(
      toSerializedError(new Error(`Provider '${key.providerId}' does not support ACP`))
    ).error;
  }

  // Ninebrains: H-05. Every agent process starts here, whoever asked for the session.
  if (deps.requireLimits && !key.limits) {
    throw acpErr.spawnFailed(
      toSerializedError(new Error('Chat UI needs its credential limits, and this session has none'))
    ).error;
  }

  const routeKey = makeAcpConnectionKey(key.providerId, key.cwd);
  const spawn = await deps.agentHost.buildAcpSpawn(key.providerId, {
    cwd: key.cwd,
    env: { ...key.env, ...key.limits?.env },
  });
  if (!spawn.success) {
    throw acpErr.spawnFailed(toSerializedError(new Error(agentHostErrorMessage(spawn.error))))
      .error;
  }

  const env = applyGitCredentialsToEnv(spawn.data.env, key.limits?.gitCredentials);
  const connection = await createAcpAgentConnection(
    {
      host: deps.host,
      behavior: binding.behavior,
      logger: deps.logger,
    },
    {
      providerId: key.providerId,
      spawn: { ...spawn.data, env },
      scope,
      buildClient: (agent, normalize) =>
        deps.buildClient(agent, {
          key: routeKey,
          generation,
          providerId: key.providerId,
          cwd: key.cwd,
          env,
          normalize,
        }),
      onClosed: (exitCode) => onClosed(routeKey, generation, exitCode),
    }
  );
  if (isErr(connection)) throw connection.error;

  return {
    key: routeKey,
    generation,
    providerId: key.providerId,
    cwd: key.cwd,
    env,
    agent: connection.data.agent,
    normalize: connection.data.normalize,
    supportsLoadSession: connection.data.supportsLoadSession,
    mcpCapabilities: connection.data.mcpCapabilities,
  };
}

function agentHostErrorMessage(error: AgentHostError): string {
  return 'message' in error ? error.message : error.type;
}

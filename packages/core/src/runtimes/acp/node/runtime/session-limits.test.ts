import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionLimits } from '#runtimes/acp/api';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { acpConnectionCacheKey } from '#runtimes/acp/node/connection/source';
import { AcpRuntime } from './runtime';
import type { AcpRuntimeDeps } from './types';

const limits: AcpSessionLimits = {
  env: { GH_TOKEN: 'nobody', GITHUB_TOKEN: '' },
  gitCredentials: {
    mode: 'effective-account',
    channel: { port: 4100, nonce: 'the-nonce' },
    hosts: ['github.com'],
  },
  noMcp: true,
  skipPlugins: ['noisy@market'],
};
const configured = { GH_TOKEN: 'configured', GITHUB_TOKEN: 'configured', KEPT: 'yes' };

let runtime: AcpRuntime;
afterEach(() => runtime.dispose());

function start(options: { requireLimits?: boolean; canLimit?: boolean } = {}) {
  const limitSession = vi.fn((asked: object) => ({ _meta: { asked } }));
  const harness: ReturnType<typeof makeAcpHarness> = makeAcpHarness({
    requireLimits: options.requireLimits ?? true,
    acpBehavior: {
      buildSpawn: () => ({
        command: '/fake/node',
        args: [],
        env: { GH_TOKEN: 'plugin', GIT_CONFIG_COUNT: '0' },
      }),
      connect: (io, toClient) => harness.agent.behavior.connect(io, toClient),
      ...(options.canLimit === false ? {} : { limitSession }),
    },
  } satisfies Partial<AcpRuntimeDeps> & Parameters<typeof makeAcpHarness>[0]);
  const spawn = vi.spyOn(harness.fakeHost, 'spawn');
  const readMcpServers = vi.spyOn(harness.deps.agentHost, 'readMcpServers').mockResolvedValue({
    success: true,
    data: [{ name: 'users-own', transport: { type: 'stdio', command: 'x' } }] as never,
  });
  runtime = new AcpRuntime(harness.deps);
  return { harness, spawn, readMcpServers };
}

describe('ACP session limits', () => {
  it('start the agent process with the limits applied last', async () => {
    const { spawn, harness, readMcpServers } = start();
    const input = makeStartInput({ env: configured, limits });
    expect(await runtime.launchSession(input)).toMatchObject({ success: true });

    const { env } = spawn.mock.calls[0]![0];
    expect(env).toMatchObject({
      KEPT: 'yes',
      GH_TOKEN: 'nobody',
      GITHUB_TOKEN: '',
      EMDASH_GIT_CREDENTIAL_PORT: '4100',
      EMDASH_GIT_CREDENTIAL_NONCE: 'the-nonce',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_0: '',
    });
    expect(harness.agent.newSession).toHaveBeenCalledWith({
      cwd: input.cwd,
      mcpServers: [],
      _meta: { asked: { noMcp: true, skipPlugins: ['noisy@market'] } },
    });
    expect(readMcpServers).not.toHaveBeenCalled();
  });

  it('reach a session that is loaded again, and the terminals it opens', async () => {
    const { harness } = start();
    const input = makeStartInput({ sessionId: 'old', env: configured, limits });
    await runtime.launchSession(input);
    expect(harness.agent.loadSession).toHaveBeenCalledWith(
      expect.objectContaining({ mcpServers: [], _meta: expect.anything() })
    );
    await harness.client().createTerminal!({ sessionId: 'old', command: 'env' });
    expect(harness.fakeHost.spawnTerminalFn.mock.calls[0]![0].env).toMatchObject({
      GH_TOKEN: 'nobody',
      EMDASH_GIT_CREDENTIAL_NONCE: 'the-nonce',
    });
  });

  it('keep the MCP servers of a session that may have them', async () => {
    const { harness, readMcpServers } = start({ canLimit: false });
    const allowed = { ...limits, noMcp: false, skipPlugins: [] };
    expect(await runtime.launchSession(makeStartInput({ limits: allowed }))).toMatchObject({
      success: true,
    });
    expect(readMcpServers).toHaveBeenCalled();
    expect(harness.agent.newSession.mock.calls[0]![0]).not.toHaveProperty('_meta');
  });

  it('are required: without them no process starts, attached or launched', async () => {
    const { spawn } = start();
    const refused = { success: false, error: { type: 'spawn_failed' } };
    expect(await runtime.launchSession(makeStartInput({ env: configured }))).toMatchObject(refused);
    await runtime.attachSession(makeStartInput({ conversationId: 'conv-2', env: configured }));
    expect(await runtime.manager.ensureActivation('conv-2')).toMatchObject(refused);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('are refused for a provider that cannot apply them', async () => {
    const { spawn } = start({ canLimit: false });
    expect(await runtime.launchSession(makeStartInput({ limits }))).toMatchObject({
      success: false,
      error: { type: 'spawn_failed' },
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('are not asked for elsewhere', async () => {
    const { spawn, harness } = start({ requireLimits: false });
    const input = makeStartInput({ env: configured });
    expect(await runtime.launchSession(input)).toMatchObject({ success: true });
    expect(spawn.mock.calls[0]![0].env.GH_TOKEN).toBe('configured');
    expect(harness.agent.newSession.mock.calls[0]![0]).not.toHaveProperty('_meta');
  });

  it('never share a process with other limits, or show in its key', () => {
    const key = { providerId: 'claude', cwd: '/w' };
    const limited = acpConnectionCacheKey({ ...key, limits });
    expect(limited).not.toBe(acpConnectionCacheKey(key));
    expect(limited).not.toBe(
      acpConnectionCacheKey({ ...key, limits: { ...limits, noMcp: false } })
    );
    expect(limited).not.toContain('the-nonce');
  });

  it('are not written to disk', async () => {
    const { harness } = start();
    await runtime.launchSession(makeStartInput({ limits }));
    await runtime.stopSession('conv-1');
    const saved = JSON.stringify(await harness.deps.intents.list());
    expect(saved).toContain('conv-1');
    expect(saved).not.toContain('the-nonce');
  });
});

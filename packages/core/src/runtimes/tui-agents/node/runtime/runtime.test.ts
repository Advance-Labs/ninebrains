import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import { ReplicaLog } from '@emdash/wire/live';
import { defineContract } from '@emdash/wire/rpc';
import { flushStateTurn, observe, peek } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it, vi } from 'vitest';
import type { TuiAgentStartInput } from '#runtimes/tui-agents/api';
import { tuiAgentsContract } from '#runtimes/tui-agents/api';
import type {
  AgentPluginHost,
  ITrustBehavior,
  ResolvedTuiProvider,
} from '#services/agent-plugins/api/plugins';
import type { ConversationLifecycleReporter } from '#services/conversation-reports/node';
import { createRecordingConversationLifecycleReporter } from '#services/conversation-reports/node/testing';
import type { IExecutionContext } from '#services/exec/api';
import { tmuxArgs } from '#services/pty/api';
import { makeLegacyTmuxSessionName, makeTmuxSessionName } from '#services/pty/api';
import { FakePtySpawner } from '#services/pty/testing';
import { SessionImageStore } from '#services/session-images/node';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import {
  expectNoSessionResidue,
  mapContainer,
  type LeakCheckContainer,
} from '#services/session-lifecycle/node/testing';
import type { PromptSpillResult } from './prompt-spill';
import { AGENT_STATUS_IDLE_MS, TuiAgentsRuntime } from './runtime';

function createRuntime(
  options: {
    clock?: ManualClock;
    lifecycle?: ConstructorParameters<typeof TuiAgentsRuntime>[0]['lifecycle'];
    exec?: Partial<IExecutionContext>;
    intents?: ReturnType<typeof createMemorySessionIntentStore>;
    conversationReports?: ConversationLifecycleReporter;
    hooks?: ResolvedTuiProvider['hooks'];
    trustWorkspace?: ITrustBehavior['trustWorkspace'];
    spillPrompt?: (prompt: string) => Promise<PromptSpillResult>;
    platform?: NodeJS.Platform;
    userEnv?: NodeJS.ProcessEnv;
    commandEnv?: Record<string, string>;
    command?: string;
    args?: string[];
    sessionControl?: boolean;
    images?: SessionImageStore;
  } = {}
) {
  const spawner = new FakePtySpawner();
  const hooks = options.hooks ?? { kind: 'none' as const };
  const provider: ResolvedTuiProvider = {
    name: 'Test Agent',
    prompt: { kind: 'argv' },
    hooks,
    buildCommand: () => ({ command: 'agent', args: ['run'], env: {} }),
  };
  const agentHost = {
    homeDir: '/home/test-user',
    resolveTuiProvider: vi.fn(() => provider),
    get: vi.fn(() => ({
      capabilities: { hooks },
      behavior: options.trustWorkspace ? { trust: { trustWorkspace: options.trustWorkspace } } : {},
    })),
    buildPromptCommand: vi.fn(() =>
      Promise.resolve(
        ok({
          command: options.command ?? 'agent',
          args: options.args ?? ['run', 'hello world'],
          env: options.commandEnv ?? { AGENT: '1' },
        })
      )
    ),
  } as unknown as AgentPluginHost;
  const exec = {
    root: '',
    supportsLocalSpawn: true,
    exec: vi.fn(() => Promise.resolve({ stdout: '', stderr: '' })),
    execStreaming: vi.fn(() => Promise.resolve({ exitCode: 0 })),
    dispose: vi.fn(),
    ...options.exec,
  } satisfies IExecutionContext;
  const runtime = new TuiAgentsRuntime({
    agentHost,
    env: async () =>
      options.userEnv ??
      (options.platform === 'win32'
        ? { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
        : { PATH: '/bin', SHELL: '/bin/bash' }),
    exec,
    intents: options.intents ?? createMemorySessionIntentStore(),
    conversationReports: options.conversationReports,
    spawner,
    clock: options.clock,
    platform: options.platform,
    lifecycle: options.lifecycle,
    spillPrompt: options.spillPrompt,
    sessionControl: options.sessionControl,
    images: options.images,
    logger: noopLogger,
  });
  return { runtime, spawner, agentHost, exec };
}

function startInput(overrides: Partial<TuiAgentStartInput> = {}): TuiAgentStartInput {
  return {
    conversationId: 'conversation-1',
    providerId: 'test',
    cwd: '/workspace',
    sessionId: null,
    model: null,
    initialPrompt: 'hello',
    cols: 120,
    rows: 30,
    ...overrides,
  };
}

function readAgentStatus(
  runtime: TuiAgentsRuntime,
  conversationId = 'conversation-1'
): string | undefined {
  return peek(runtime.agentStatesLiveModel.get(undefined)!.states.list)[conversationId]?.status;
}

const WINDOWS_PC = { viewerId: 'a', label: 'Windows PC' };
const MACBOOK = { viewerId: 'b', label: 'MacBook Pro' };

describe('TuiAgentsRuntime session control', () => {
  const published = (runtime: TuiAgentsRuntime) =>
    peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1'];

  it('publishes the size the agent has, not the size it started with', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    runtime.resize('conversation-1', 90, 25);
    spawner.processes[0]!.emitData('output republishes the session');

    expect(published(runtime)).toMatchObject({ cols: 90, rows: 25 });
    expect(published(runtime)).not.toHaveProperty('controller');
    await runtime.dispose();
  });

  it('publishes that nobody has control until a viewer takes it', async () => {
    const { runtime } = createRuntime({ sessionControl: true });
    await runtime.startSession(startInput());
    expect(published(runtime)?.controller).toBeNull();
    runtime.resize('conversation-1', 70, 20);
    expect(published(runtime)).toMatchObject({ cols: 70, rows: 20, controller: null });
    await runtime.dispose();
  });

  it('publishes a takeover as one update with a newer since, even if the clock goes back', async () => {
    const clock = createManualClock();
    const now = vi.spyOn(clock, 'now').mockReturnValue(5_000);
    const { runtime } = createRuntime({ sessionControl: true, clock });
    await runtime.startSession(startInput({ viewer: WINDOWS_PC }));
    const updates: unknown[] = [];
    const list = runtime.sessionsLiveModel.get(undefined)!.states.list;
    const scope = createScope({ label: 'test' });
    observe(list, () => void updates.push(published(runtime)), { scope });
    flushStateTurn();
    updates.length = 0;
    const take = (viewer: typeof MACBOOK, cols: number) => {
      runtime.takeControl({ conversationId: 'conversation-1', viewer, cols, rows: 20 });
      flushStateTurn();
    };
    take(MACBOOK, 60);
    now.mockReturnValue(10);
    take(WINDOWS_PC, 80);
    await scope.dispose();

    expect(updates).toEqual([
      expect.objectContaining({ cols: 60, rows: 20, controller: { ...MACBOOK, since: 5_001 } }),
      expect.objectContaining({ cols: 80, rows: 20, controller: { ...WINDOWS_PC, since: 5_002 } }),
    ]);
    await runtime.dispose();
  });

  it('settles on one size and one controller with two desktops attached', async () => {
    const { runtime, spawner } = createRuntime({
      sessionControl: true,
      clock: createManualClock(1_000),
    });
    await runtime.startSession(startInput({ viewer: WINDOWS_PC }));
    await expect(runtime.startSession(startInput({ viewer: MACBOOK, cols: 60 }))).resolves.toEqual(
      ok({ outcome: 'attached' })
    );
    expect(published(runtime)?.controller).toEqual({ ...WINDOWS_PC, since: 1_000 });

    expect(runtime.resize('conversation-1', 60, 20, MACBOOK).success).toBe(true);
    expect(runtime.resize('conversation-1', 61, 21).success).toBe(true);
    expect(spawner.processes[0]!.resizes).toEqual([]);
    runtime.takeControl({
      conversationId: 'conversation-1',
      viewer: MACBOOK,
      cols: 60,
      rows: 20,
    });
    runtime.resize('conversation-1', 120, 30, WINDOWS_PC);

    expect(spawner.processes[0]!.resizes).toEqual([{ cols: 60, rows: 20 }]);
    expect(published(runtime)).toMatchObject({ cols: 60, rows: 20, controller: MACBOOK });
    await runtime.dispose();
  });

  it('keeps control and size when the agent crashes and is started again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = createManualClock();
    const { runtime, spawner } = createRuntime({ clock, sessionControl: true });
    try {
      await runtime.startSession(startInput({ viewer: WINDOWS_PC }));
      runtime.takeControl({
        conversationId: 'conversation-1',
        viewer: MACBOOK,
        cols: 60,
        rows: 20,
      });
      await clock.advanceBy(4_000);
      spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
      await vi.advanceTimersByTimeAsync(500);

      expect(spawner.specs).toHaveLength(2);
      expect(spawner.specs[1]).toMatchObject({ cols: 60, rows: 20 });
      expect(published(runtime)).toMatchObject({
        status: 'running',
        cols: 60,
        rows: 20,
        controller: MACBOOK,
      });
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('returns control to its holder when a start fails', async () => {
    const { runtime, spawner } = createRuntime({ sessionControl: true });
    await runtime.startSession(startInput({ viewer: WINDOWS_PC }));
    await runtime.stopSession('conversation-1');
    spawner.failWith = new Error('no pty');
    await runtime.startSession(startInput({ viewer: MACBOOK }));

    expect(published(runtime)?.controller).toMatchObject(WINDOWS_PC);
    await runtime.dispose();
  });

  it('is unavailable on a host without it', async () => {
    const { runtime } = createRuntime();
    await runtime.startSession(startInput({ viewer: WINDOWS_PC }));
    const input = { conversationId: 'conversation-1', viewer: MACBOOK, cols: 60, rows: 20 };
    expect(runtime.takeControl(input)).toMatchObject({ error: { type: 'runtime-unavailable' } });
    const image = { mimeType: 'image/png', bytes: async () => new Uint8Array() };
    expect(await runtime.uploadImage('conversation-1', image)).toMatchObject({
      error: { type: 'upload-unavailable' },
    });
    await runtime.dispose();
  });

  it('stores images while the agent runs and removes them with the conversation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tui-images-'));
    const { runtime } = createRuntime({ images: new SessionImageStore(root) });
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const image = { mimeType: 'image/png', bytes: async () => bytes };
    try {
      expect(await runtime.uploadImage('conversation-1', image)).toMatchObject({
        error: { type: 'not-found' },
      });
      await runtime.startSession(startInput());
      const stored = await runtime.uploadImage('conversation-1', image);
      if (!stored.success) throw new Error(stored.error.message);
      expect(new Uint8Array(await readFile(stored.data.path))).toEqual(bytes);

      await runtime.deleteSession('conversation-1');
      await expect(readFile(stored.data.path)).rejects.toThrow('ENOENT');
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  // The runtime never uses tmux on Windows.
  it.skipIf(process.platform === 'win32')(
    "attaches to the agent another desktop's project started before the upgrade, and kills it",
    async () => {
      const stored = Buffer.from(
        JSON.stringify({ version: 1, identity: 'project-b:task-b:conversation-1' })
      ).toString('base64url');
      const exec = vi.fn(() =>
        Promise.resolve({ stdout: `other-desktop\t42\tv1:${stored}\n`, stderr: '' })
      );
      const { runtime, spawner } = createRuntime({ exec: { exec } });
      await runtime.startSession(
        startInput({ tmux: { identity: 'project-a:task-a:conversation-1' } })
      );
      expect(JSON.stringify(spawner.specs[0]!.invocation)).toContain('=other-desktop');

      await runtime.deleteSession('conversation-1');
      expect(exec).toHaveBeenCalledWith('tmux', tmuxArgs(['kill-session', '-t', '=other-desktop']));
      await runtime.dispose();
    }
  );
});

describe('TuiAgentsRuntime', () => {
  it.each(['fresh', 'resume'] as const)(
    'recovers a %s launch using the session id captured after switching sessions',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const clock = createManualClock();
      const reports = createRecordingConversationLifecycleReporter();
      const { runtime, spawner, agentHost } = createRuntime({
        clock,
        conversationReports: reports,
      });
      try {
        if (mode === 'resume') {
          await runtime.resumeSession(startInput({ sessionId: 'original-session' }));
        } else {
          await runtime.startSession(startInput());
        }
        runtime['agentStates'].applyCanonicalEvent('conversation-1', 'test', {
          kind: 'status',
          type: 'start',
          providerSessionId: 'switched-session',
        });
        expect(reports.providerIds).toEqual([
          { conversationId: 'conversation-1', providerSessionId: 'switched-session' },
        ]);

        // Crash outside the early-resume fallback window.
        await clock.advanceBy(4_000);
        spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
        await vi.advanceTimersByTimeAsync(500);

        expect(spawner.processes).toHaveLength(2);
        expect(agentHost.buildPromptCommand).toHaveBeenLastCalledWith(
          'test',
          expect.objectContaining({
            isResuming: true,
            providerSessionId: 'switched-session',
            initialPrompt: undefined,
          })
        );
        expect(reports.started.at(-1)).toEqual({
          conversationId: 'conversation-1',
          providerSessionId: 'switched-session',
          resumeOutcome: 'loaded',
        });
      } finally {
        await runtime.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('retains stopped output when replacement spawning fails', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('retained screen');
    await runtime.stopSession('conversation-1');
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    const previous = await output.snapshot();
    spawner.failWith = new Error('spawn failed');
    const result = await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    expect(result.success).toBe(false);
    expect(await output.snapshot()).toMatchObject({
      generation: previous.generation,
      sequence: previous.sequence,
      data: previous.data,
    });
    await runtime.dispose();
  });

  it('clears a stuck working status when output goes silent, even without a stop hook', async () => {
    // A provider whose start hook owns 'working' (like Claude): the runtime never promotes
    // from output for it, and its only in-session idle signal is the stop hook. If that hook
    // is dropped, the output-silence timer is what returns the spinner to idle.
    const clock = createManualClock(0);
    const { runtime, spawner } = createRuntime({
      clock,
      hooks: { kind: 'config', scope: 'workspace', supportedEvents: ['start'] },
    });
    try {
      await runtime.startSession(startInput({ initialPrompt: undefined }));
      runtime['agentStates'].applyCanonicalEvent('conversation-1', 'test', {
        kind: 'status',
        type: 'start',
      });
      spawner.processes[0]!.emitData('working...');
      expect(readAgentStatus(runtime)).toBe('working');

      // No stop hook ever arrives; output stops.
      await clock.advanceBy(AGENT_STATUS_IDLE_MS);
      expect(readAgentStatus(runtime)).toBe('idle');
    } finally {
      await runtime.dispose();
    }
  });

  it('drives working from output for a provider without a start hook, then back to idle', async () => {
    const clock = createManualClock(0);
    const { runtime, spawner } = createRuntime({ clock, hooks: { kind: 'none' } });
    try {
      await runtime.startSession(startInput({ initialPrompt: undefined }));
      expect(readAgentStatus(runtime)).toBeUndefined();

      spawner.processes[0]!.emitData('generating a reply');
      expect(readAgentStatus(runtime)).toBe('working');

      // Output keeps the timer alive; a chunk just before the deadline defers idle.
      await clock.advanceBy(AGENT_STATUS_IDLE_MS - 1);
      spawner.processes[0]!.emitData('more output');
      await clock.advanceBy(AGENT_STATUS_IDLE_MS - 1);
      expect(readAgentStatus(runtime)).toBe('working');

      await clock.advanceBy(1);
      expect(readAgentStatus(runtime)).toBe('idle');
    } finally {
      await runtime.dispose();
    }
  });

  it('refreshes a retained Wire output follower when a process is replaced', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('original screen');
    const contract = defineContract({ output: tuiAgentsContract.output });
    const wire = createTestWire(contract, { output: (key) => runtime.outputLog(key) });
    let screen = '';
    const replica = new ReplicaLog(
      wire.client.output.handle({ conversationId: 'conversation-1' }),
      {
        store: {
          reset(data) {
            screen = data.text;
          },
          append(chunk) {
            screen += chunk;
          },
        },
      }
    );
    try {
      await replica.ready;
      expect(screen).toBe('original screen');
      await runtime.stopSession('conversation-1');
      expect(screen).toBe('original screen');
      await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
      spawner.processes[1]!.emitData('resumed screen');
      await vi.waitFor(() => expect(screen).toBe('resumed screen'));
      await runtime.deactivateSession('conversation-1', 'workspace');
      await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
      spawner.processes[2]!.emitData('replacement screen');
      await vi.waitFor(() => expect(screen).toBe('replacement screen'));
      spawner.processes[2]!.emitData(' and live output');
      await vi.waitFor(() => expect(screen).toBe('replacement screen and live output'));
    } finally {
      await replica.dispose();
      wire.dispose();
      await runtime.dispose();
    }
  });

  it('retains a silent session and its output beyond an hour with an attached client', async () => {
    const clock = createManualClock(0);
    const { runtime, spawner } = createRuntime({
      clock,
      lifecycle: { sweepIntervalMs: 61 * 60_000 },
    });
    await runtime.startSession(startInput());
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    const unsubscribe = await output.subscribe(() => {});
    try {
      spawner.processes[0]!.emitData('previous output\n');
      await clock.advanceBy(61 * 60_000);
      // Drain the asynchronous sweep before checking the negative assertion.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(spawner.processes[0]!.killCount).toBe(0);
      expect(await output.snapshot()).toMatchObject({ data: { text: 'previous output\n' } });
      expect(
        peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
      ).toMatchObject({ status: 'running' });
    } finally {
      unsubscribe();
      await runtime.dispose();
    }
  });

  it('keeps an existing output subscriber connected after eviction and explicit resume', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    const updates = vi.fn();
    const unsubscribe = await output.subscribe(updates);
    try {
      spawner.processes[0]!.emitData('old output');
      await runtime.deactivateSession('conversation-1', 'workspace');
      await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
      spawner.processes[1]!.emitData('resumed output');
      expect(updates).toHaveBeenLastCalledWith(
        expect.objectContaining({
          delta: { chunk: 'resumed output' },
        })
      );
      expect(await output.snapshot()).toMatchObject({ data: { text: 'resumed output' } });
      await runtime.deleteSession('conversation-1');
      unsubscribe();
      expectNoSessionResidue('conversation-1', leakContainers(runtime));
    } finally {
      unsubscribe();
      await runtime.dispose();
    }
  });

  it('starts a clean output run on resume while keeping stopped history until then', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    spawner.processes[0]!.emitData('old screen');
    const previous = await output.snapshot();
    await runtime.stopSession('conversation-1');
    expect(await output.snapshot()).toMatchObject({
      generation: previous.generation,
      sequence: previous.sequence,
      data: previous.data,
    });
    await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    spawner.processes[1]!.emitData('new screen');
    spawner.processes[0]!.emitData('late output from the retired process');
    expect(await output.snapshot()).toMatchObject({ data: { text: 'new screen' } });
    expect((await output.snapshot()).generation).not.toBe(previous.generation);
    await runtime.dispose();
  });

  it('starts eagerly and output attachment does not spawn', async () => {
    const { runtime, spawner } = createRuntime();

    await runtime.outputLog({ conversationId: 'conversation-1' }).snapshot();
    expect(spawner.specs).toHaveLength(0);

    await expect(runtime.startSession(startInput())).resolves.toEqual(ok({ outcome: 'started' }));

    expect(spawner.specs).toEqual([
      {
        invocation: {
          kind: 'argv',
          executable: 'agent',
          argv: ['run', 'hello world'],
        },
        cwd: '/workspace',
        env: {
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          TERM_PROGRAM: 'emdash',
          AGENT: '1',
        },
        cols: 120,
        rows: 30,
      },
    ]);

    await runtime.outputLog({ conversationId: 'conversation-1' }).snapshot();
    expect(spawner.specs).toHaveLength(1);
  });

  it('merges final Windows provider environment overlays case-insensitively', async () => {
    const { runtime, spawner } = createRuntime({
      platform: 'win32',
      commandEnv: { PATH: 'C:\\base' },
    });

    await runtime.startSession(startInput({ providerVars: { Path: 'C:\\override' } }));

    expect(spawner.specs[0]?.env).toMatchObject({ PATH: 'C:\\override' });
    expect(
      Object.keys(spawner.specs[0]?.env ?? {}).filter((key) => key.toLowerCase() === 'path')
    ).toEqual(['PATH']);
  });

  it('launches Windows cmd providers through an explicit cmd wrapper', async () => {
    const command = 'C:\\Program Files\\npm\\provider.cmd';
    const { runtime, spawner } = createRuntime({
      platform: 'win32',
      command,
      commandEnv: {
        PATH: 'C:\\Program Files\\npm',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
    });

    await runtime.startSession(startInput({ cwd: 'C:\\workspace' }));

    expect(spawner.specs[0]).toMatchObject({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments: expect.stringContaining(command),
      },
      cwd: 'C:\\workspace',
    });
  });

  it('trusts the workspace only when the start input opts in', async () => {
    const trustWorkspace = vi.fn(async () => {});
    const { runtime } = createRuntime({ trustWorkspace });

    await runtime.startSession(startInput());
    expect(trustWorkspace).not.toHaveBeenCalled();

    await runtime.startSession(
      startInput({ conversationId: 'conversation-2', trustWorkspace: true })
    );
    expect(trustWorkspace).toHaveBeenCalledWith(expect.any(Object), {
      workspacePath: '/workspace',
    });
  });

  it('delivers hook events when hook installation fails', async () => {
    const { runtime, spawner } = createRuntime({
      hooks: { kind: 'config', scope: 'global', supportedEvents: ['stop'] },
    });
    vi.spyOn(runtime['hookInstaller'], 'ensureHooksInstalled').mockResolvedValue(false);

    await runtime.startSession(startInput());
    try {
      const env = spawner.specs[0]?.env;
      expect(env).toMatchObject({
        EMDASH_PTY_ID: 'conversation-1',
        EMDASH_HOOK_PORT: expect.stringMatching(/^\d+$/),
        EMDASH_HOOK_NONCE: expect.any(String),
        EMDASH_HOOK_TOKEN: expect.any(String),
      });
      if (!env?.EMDASH_HOOK_PORT || !env.EMDASH_HOOK_NONCE) {
        throw new Error('hook endpoint was not provided');
      }

      const response = await fetch(`http://127.0.0.1:${env.EMDASH_HOOK_PORT}/hook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Emdash-Token': env.EMDASH_HOOK_NONCE,
          'X-Emdash-Pty-Id': 'conversation-1',
          'X-Emdash-Event-Type': 'stop',
        },
        body: '{}',
      });

      expect(response.status).toBe(200);
      expect(peek(runtime.agentStatesLiveModel.get(undefined)!.states.list)).toMatchObject({
        'conversation-1': { status: 'completed' },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('wraps command execution with shellSetup and tmux', async () => {
    const { runtime, spawner } = createRuntime();

    await runtime.startSession(
      startInput({
        shellSetup: 'source ~/.profile',
        tmux: { identity: 'project:task:conversation-1' },
      })
    );

    const { invocation } = spawner.specs[0]!;
    expect(invocation.kind).toBe('argv');
    if (invocation.kind !== 'argv') throw new Error('Expected argv invocation');
    expect(invocation.executable).toBe('/bin/bash');
    expect(invocation.argv[0]).toBe('-lc');
    expect(invocation.argv[1]).toContain('tmux -L ninebrains -u attach-session');
    expect(invocation.argv[1]).toMatch(/workspace-[a-f0-9]{10}/u);
    expect(invocation.argv[1]).toContain('source ~/.profile && agent run');
    expect(invocation.argv[1]).toContain('hello world');
  });

  it('resolves a readable metadata-backed tmux session from its stable identity', async () => {
    const { runtime, spawner, exec } = createRuntime();

    await runtime.startSession(
      startInput({
        cwd: '/workspace/Fix login',
        tmux: { identity: 'project:task:conversation-1' },
      })
    );

    const { invocation } = spawner.specs[0]!;
    expect(invocation.kind).toBe('argv');
    if (invocation.kind !== 'argv') throw new Error('Expected argv invocation');
    expect(invocation.argv[1]).toMatch(/fix-login-[a-f0-9]{10}/u);
    expect(invocation.argv[1]).toContain('@emdash_identity');
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      tmuxArgs([
        '-u',
        'list-sessions',
        '-F',
        '#{session_name}\t#{session_activity}\t#{@emdash_identity}\t#{pid}',
      ])
    );
  });

  it('resolves the Windows default shell, applies setup, and removes tmux intent', async () => {
    const { runtime, spawner, exec } = createRuntime({ platform: 'win32' });

    await runtime.startSession(
      startInput({
        cwd: 'C:\\workspace',
        shellSetup: 'set READY=1',
        tmux: { identity: 'must-not-run' },
      })
    );

    expect(spawner.specs[0]).toMatchObject({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments: expect.stringContaining('/d /s /c set READY=1 &&'),
      },
    });
    const windowsInvocation = spawner.specs[0]!.invocation;
    expect(
      windowsInvocation.kind === 'windows-command-line' ? windowsInvocation.rawArguments : ''
    ).not.toContain('tmux');
    await runtime.reconcile();
    await runtime.dispose();
    expect(exec.exec).not.toHaveBeenCalled();
  });

  it('attaches to an already running session without replacing config', async () => {
    const { runtime, spawner, agentHost } = createRuntime();

    await expect(runtime.startSession(startInput({ initialPrompt: 'first' }))).resolves.toEqual(
      ok({ outcome: 'started' })
    );
    await expect(
      runtime.resumeSession(
        startInput({ initialPrompt: 'second', sessionId: 'provider-session', cols: 90 })
      )
    ).resolves.toEqual(ok({ outcome: 'attached' }));

    expect(spawner.specs).toHaveLength(1);
    expect(agentHost.buildPromptCommand).toHaveBeenCalledTimes(1);
    expect(spawner.specs[0]!.cols).toBe(120);
  });

  it('returns a typed spawn failure when the PTY cannot be created', async () => {
    const { runtime, spawner } = createRuntime();
    spawner.failWith = new Error('spawn failed');

    const result = await runtime.startSession(startInput());

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatchObject({
        type: 'spawn-failed',
        conversationId: 'conversation-1',
        message: 'Error: spawn failed',
      });
    }
    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toMatchObject({
      'conversation-1': { status: 'exited' },
    });
  });

  it('spills large prompts inside the Host runtime and cleans them when stopped', async () => {
    const cleanup = vi.fn(async () => undefined);
    const spillPrompt = vi.fn(async () => ({
      prompt: 'Read /host/tmp/task-context.md and complete the task.',
      spilled: true,
      cleanup,
    }));
    const { runtime, agentHost } = createRuntime({ spillPrompt });
    const largePrompt = 'x'.repeat(20_000);

    await runtime.startSession(startInput({ initialPrompt: largePrompt }));

    expect(spillPrompt).toHaveBeenCalledWith(largePrompt);
    expect(agentHost.buildPromptCommand).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        initialPrompt: 'Read /host/tmp/task-context.md and complete the task.',
      })
    );

    await runtime.stopSession('conversation-1');
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('stops and deletes sessions while cleaning up tmux', async () => {
    const identity = 'project:task:conversation-1';
    const sessionName = makeTmuxSessionName(identity, 'workspace');
    const encodedIdentity = Buffer.from(JSON.stringify({ version: 1, identity }), 'utf8').toString(
      'base64url'
    );
    const exec = vi.fn(async () => ({
      stdout: `${sessionName}\t42\tv1:${encodedIdentity}\n`,
      stderr: '',
    }));
    const { runtime, spawner } = createRuntime({ exec: { exec } });

    await runtime.startSession(startInput({ tmux: { identity } }));
    await runtime.stopSession('conversation-1');

    expect(spawner.processes[0]!.killCount).toBeGreaterThan(0);
    await vi.waitFor(() => {
      expect(exec).toHaveBeenCalledWith(
        'tmux',
        tmuxArgs(['kill-session', '-t', `=${sessionName}`])
      );
    });

    await runtime.startSession(startInput({ tmux: { identity } }));
    await runtime.deleteSession('conversation-1');
    await vi.waitFor(() =>
      expect(exec).toHaveBeenCalledWith('tmux', tmuxArgs(['kill-session', '-t', `=${sessionName}`]))
    );
  });

  it(
    'dispose kills pty clients but never issues a tmux kill-session, so agents keep working ' +
      'while the app is closed or updating',
    async () => {
      const identity = 'project:task:conversation-1';
      const sessionName = makeTmuxSessionName(identity, 'workspace');
      const encodedIdentity = Buffer.from(
        JSON.stringify({ version: 1, identity }),
        'utf8'
      ).toString('base64url');
      const exec = vi.fn(async () => ({
        stdout: `${sessionName}\t42\tv1:${encodedIdentity}\n`,
        stderr: '',
      }));
      const { runtime, spawner } = createRuntime({ exec: { exec } });

      await runtime.startSession(startInput({ tmux: { identity } }));
      exec.mockClear();
      await runtime.dispose();

      // Quit must detach, not destroy: the pty client dies with the app, but the
      // tmux server (and the agent process inside it) must survive so the user can
      // reattach after reopening the app or finishing an update.
      expect(spawner.processes[0]!.killCount).toBeGreaterThan(0);
      // Matched on the verb alone, not on exact argv: a regression that killed the session
      // with a different target form (bare name, `$id`, extra flags) must still trip this.
      expect(exec).not.toHaveBeenCalledWith('tmux', expect.arrayContaining(['kill-session']));
    }
  );

  it('falls back to a fresh session when resume exits immediately', async () => {
    const { runtime, spawner, agentHost } = createRuntime();

    const result = await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    expect(result).toEqual(ok({ outcome: 'resumed' }));

    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });

    await vi.waitFor(() => {
      expect(spawner.specs).toHaveLength(2);
    });
    expect(agentHost.buildPromptCommand).toHaveBeenNthCalledWith(
      1,
      'test',
      expect.objectContaining({ isResuming: true, initialPrompt: undefined })
    );
    expect(agentHost.buildPromptCommand).toHaveBeenNthCalledWith(
      2,
      'test',
      expect.objectContaining({ isResuming: false, initialPrompt: 'hello' })
    );
  });

  it('deactivates idle sessions after the configured output inactivity period', async () => {
    const clock = createManualClock(0);
    const { runtime } = createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
    });

    await runtime.startSession(startInput());

    await clock.advanceBy(1_200);

    await vi.waitFor(() => {
      expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toEqual({});
    });
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
  });

  it('idle sweep skips the tmux spawn when no sessions are tracked', async () => {
    const clock = createManualClock(0);
    const exec = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
    createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
      exec: { exec },
    });

    await clock.advanceBy(1_200);

    expect(exec).not.toHaveBeenCalled();
  });

  it('uses batched tmux activity to keep detached tmux sessions active', async () => {
    const clock = createManualClock(1_000_000);
    const exec = vi.fn(() =>
      Promise.resolve({
        stdout: `emdash-test\t${Math.floor(clock.now() / 1000)}\t\n`,
        stderr: '',
      })
    );
    const { runtime, spawner } = createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
      exec: { exec },
    });

    const identity = 'project:task:conversation-1';
    const readableName = makeTmuxSessionName(identity, 'workspace');
    exec.mockResolvedValue({
      stdout: `${readableName}\t${Math.floor(clock.now() / 1000)}\t\n`,
      stderr: '',
    });
    await runtime.startSession(startInput({ tmux: { identity } }));

    await clock.advanceBy(1_200);

    expect(exec).toHaveBeenCalledWith(
      'tmux',
      tmuxArgs([
        '-u',
        'list-sessions',
        '-F',
        '#{session_name}\t#{session_activity}\t#{@emdash_identity}\t#{pid}',
      ])
    );
    expect(spawner.processes[0]!.killCount).toBe(0);
    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toHaveProperty(
      'conversation-1'
    );
  });

  it('reconciles active intents only when their tmux session exists', async () => {
    const identity = 'project:task:conversation-1';
    const legacyName = makeLegacyTmuxSessionName(identity);
    const intents = createMemorySessionIntentStore();
    await intents.saveActive({
      conversationId: 'conversation-1',
      sessionId: 'provider-session',
      payload: {
        ...startInput({ sessionId: 'provider-session' }),
        tmuxSessionName: legacyName,
      },
    });
    const exec = vi.fn(() =>
      Promise.resolve({
        stdout: `${legacyName}\t42\t\n`,
        stderr: '',
      })
    );
    const { runtime, spawner } = createRuntime({
      intents,
      exec: { exec },
    });

    await runtime.reconcile();

    expect(spawner.specs).toHaveLength(1);
    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toHaveProperty(
      'conversation-1'
    );
  });

  it('suspends active intents when their tmux session is missing', async () => {
    const intents = createMemorySessionIntentStore();
    await intents.saveActive({
      conversationId: 'conversation-1',
      payload: { ...startInput(), tmuxSessionName: makeLegacyTmuxSessionName('missing') },
    });
    const { runtime } = createRuntime({ intents });

    await runtime.reconcile();

    expect(intents.snapshot()[0]).toMatchObject({
      conversationId: 'conversation-1',
      status: 'suspended',
      suspendedCause: 'process-lost',
    });
  });

  it('stopSession retains scrollback, stays sweep-inert, and remains resumable', async () => {
    const clock = createManualClock(0);
    const { runtime, spawner } = createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
    });

    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('scrollback line\n');
    await runtime.stopSession('conversation-1');

    const list = peek(runtime.sessionsLiveModel.get(undefined)!.states.list);
    expect(list['conversation-1']).toMatchObject({ status: 'exited' });
    const snapshot = await runtime.outputLog({ conversationId: 'conversation-1' }).snapshot();
    expect(JSON.stringify(snapshot)).toContain('scrollback line');

    // The stopped config tombstone keeps the key sweep-inert: nothing is evicted.
    await clock.advanceBy(2_400);
    expect(
      peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
    ).toBeDefined();

    await expect(runtime.startSession(startInput())).resolves.toEqual(ok({ outcome: 'started' }));
    expect(spawner.processes).toHaveLength(2);
  });

  it('deleteSession evicts a running session without leaking per-key state', async () => {
    const { runtime, spawner } = createRuntime();

    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('output\n');

    await runtime.deleteSession('conversation-1');

    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toEqual({});
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
  });

  it('aborts reconcile without suspending intents when the tmux listing fails', async () => {
    const intents = createMemorySessionIntentStore();
    await intents.saveActive({
      conversationId: 'conversation-1',
      payload: { ...startInput(), tmuxSessionName: makeLegacyTmuxSessionName('legacy') },
    });
    const exec = vi.fn(() => Promise.reject(new Error('tmux unavailable')));
    const { runtime, spawner } = createRuntime({ intents, exec: { exec } });

    await runtime.reconcile();

    expect(spawner.specs).toHaveLength(0);
    expect(intents.snapshot()[0]).toMatchObject({
      conversationId: 'conversation-1',
      status: 'active',
    });
  });

  it('removes persisted TUI intent when a session is killed', async () => {
    const intents = createMemorySessionIntentStore();
    const { runtime, spawner } = createRuntime({ intents });

    await runtime.startSession(startInput({ tmux: { identity: 'project:task:conversation-1' } }));
    await vi.waitFor(() => expect(intents.snapshot()).toHaveLength(1));

    await runtime.killSession('conversation-1');

    expect(spawner.processes[0]!.killCount).toBeGreaterThan(0);
    await vi.waitFor(() => expect(intents.snapshot()).toEqual([]));
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
  });

  it('seeds knowledge.md from CLAUDE.md when a context-consuming provider starts', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'emdash-tui-context-'));
    try {
      await writeFile(join(workspace, 'CLAUDE.md'), '# Claude agent context\nline two\n');
      const { runtime } = createRuntime();

      await runtime.startSession(
        startInput({ providerId: 'freebuff', cwd: workspace, conversationId: 'freebuff-1' })
      );
      await runtime.stopSession('freebuff-1');
      await runtime.dispose();

      const knowledge = await readFile(join(workspace, 'knowledge.md'), 'utf8');
      expect(knowledge).toContain('# Project knowledge');
      expect(knowledge).toContain('# Claude agent context');
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('does not seed knowledge.md for providers that read CLAUDE.md natively', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'emdash-tui-context-'));
    try {
      await writeFile(join(workspace, 'CLAUDE.md'), '# context');
      const { runtime } = createRuntime();

      await runtime.startSession(startInput({ cwd: workspace }));

      await expect(readFile(join(workspace, 'knowledge.md'), 'utf8')).rejects.toThrow();
      await runtime.dispose();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

// Property conv.sole-writer / spec §7.4: session facts (spawn, hook-captured provider id,
// activity, end, resume outcome) flow from the TUI runtime into the conversation index via
// lifecycle reports.
describe('TuiAgentsRuntime conversation lifecycle reports', () => {
  it('reports a fresh session start with no provider session id and no resume outcome', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput());

    expect(reports.started).toEqual([
      { conversationId: 'conversation-1', providerSessionId: null, resumeOutcome: null },
    ]);
  });

  it('reports the caller-declared emdash-chosen handle on a fresh spawn (spec §3.1)', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput({ chosenSessionId: 'conversation-1' }));

    expect(reports.started).toEqual([
      {
        conversationId: 'conversation-1',
        providerSessionId: 'conversation-1',
        resumeOutcome: null,
      },
    ]);
  });

  it("reports 'loaded' on resume and 'replaced-by-new' when the resume spawn exits early", async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime, spawner } = createRuntime({ conversationReports: reports });

    await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    expect(reports.started).toEqual([
      {
        conversationId: 'conversation-1',
        providerSessionId: 'provider-session',
        resumeOutcome: 'loaded',
      },
    ]);

    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    await vi.waitFor(() => {
      expect(reports.started).toHaveLength(2);
    });
    expect(reports.started[1]).toEqual({
      conversationId: 'conversation-1',
      providerSessionId: null,
      resumeOutcome: 'replaced-by-new',
    });
  });

  it('reports hook-captured provider session ids through the id-changed callback', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });
    await runtime.startSession(startInput());

    // The hook server -> pipeline chain needs a live HTTP round-trip, so drive the state
    // seam it lands on directly; the runtime's constructor callback is what is under test.
    runtime['agentStates'].setProviderSessionId('conversation-1', 'captured-session');

    expect(reports.providerIds).toEqual([
      { conversationId: 'conversation-1', providerSessionId: 'captured-session' },
    ]);
  });

  it('reports session end on stop and on process exit', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime, spawner } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput());
    await runtime.stopSession('conversation-1');
    expect(reports.ended).toEqual(['conversation-1']);

    await runtime.startSession(startInput());
    spawner.processes[1]!.emitExit({ exitCode: 0, signal: null });
    await vi.waitFor(() => {
      expect(reports.ended).toEqual(['conversation-1', 'conversation-1']);
    });
  });

  it('reports session end when a running session is deleted', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput());
    await runtime.deleteSession('conversation-1');

    expect(reports.ended).toEqual(['conversation-1']);
  });
});

type RuntimeInternals = {
  sessions: Map<string, unknown>;
  logs: Map<string, unknown>;
  configs: Map<string, unknown>;
  generations: Map<string, unknown>;
  unexpectedRespawns: Map<string, unknown>;
  controllers: Map<string, unknown>;
  registry: { get(key: string): unknown };
};

/** Reflects over the runtime's per-key maps so the shared leak check can see them. */
function leakContainers(runtime: TuiAgentsRuntime): LeakCheckContainer[] {
  const internals = runtime as unknown as RuntimeInternals;
  return [
    mapContainer('sessions', internals.sessions),
    mapContainer('logs', internals.logs),
    mapContainer('configs', internals.configs),
    mapContainer('generations', internals.generations),
    mapContainer('unexpectedRespawns', internals.unexpectedRespawns),
    mapContainer('controllers', internals.controllers),
    { name: 'ptyRegistry', has: (key) => internals.registry.get(key) !== undefined },
    {
      name: 'sessionsList',
      has: (key) => key in peek(runtime.sessionsLiveModel.get(undefined)!.states.list),
    },
    {
      name: 'agentStatesList',
      has: (key) => key in peek(runtime.agentStatesLiveModel.get(undefined)!.states.list),
    },
  ];
}

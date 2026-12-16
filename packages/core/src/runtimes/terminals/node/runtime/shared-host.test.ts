import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IExecutionContext } from '#primitives/exec/api';
import { LOCAL_HOST_REF, type HostRef } from '#primitives/host/api';
import { createMemoryKeyValueStore } from '#primitives/kv/api';
import { hostFileRef, parseAbsolute } from '#primitives/path/api';
import {
  terminalSessionKey,
  type TerminalKey,
  type TerminalSessionState,
} from '#runtimes/terminals/api';
import { makeTmuxSessionName } from '#services/pty/api';
import { FakePtySpawner } from '#services/pty/testing';
import { SessionImageStore } from '#services/session-images/node';
import { TerminalsRuntime, type TerminalsRuntimeOptions } from './runtime';

const WINDOWS_PC = { viewerId: 'a', label: 'Windows PC' };
const MACBOOK = { viewerId: 'b', label: 'MacBook Pro' };
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = { mimeType: 'image/png', bytes: async () => PNG };

/** One shell, as two desktops address it: other host ref, other project and task ids. */
const key = terminalKey(LOCAL_HOST_REF, 'project-a:task-a:leaf-1');
const sameKey = terminalKey({ type: 'remote', id: 'connection-7' }, 'project-b:task-b:leaf-1');
const sessionKey = terminalSessionKey(key);
const spec = { cwd: '/repo', env: {}, cols: 120, rows: 40 };

describe('TerminalsRuntime on a shared host', () => {
  let images: string;
  const runtimes: TerminalsRuntime[] = [];
  beforeEach(async () => {
    images = await mkdtemp(join(tmpdir(), 'terminal-images-'));
  });
  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) runtime.dispose();
    await rm(images, { recursive: true, force: true });
  });

  function setup(options: Partial<TerminalsRuntimeOptions> = {}) {
    const spawner = new FakePtySpawner();
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => ({ PATH: '/bin' }),
      sessionControl: true,
      images: new SessionImageStore(images),
      clock: createManualClock(1_000),
      ...options,
    });
    runtimes.push(runtime);
    return { runtime, spawner };
  }

  it('publishes the size the shell has, not the size it started with', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec });
    runtime.resize(key, 90, 30);
    spawner.processes[0]!.emitData('output republishes the session');

    expect(await published(runtime)).toMatchObject({ cols: 90, rows: 30 });
  });

  it('gives two desktops starting one shell at once the same process', async () => {
    const { runtime, spawner } = setup();

    const results = await Promise.all([
      runtime.start({ key, spec, viewer: WINDOWS_PC }),
      runtime.start({ key: sameKey, spec, viewer: MACBOOK }),
    ]);

    expect(results.every((result) => result.success)).toBe(true);
    expect(spawner.processes).toHaveLength(1);
    expect(Object.keys(await sessions(runtime))).toEqual([sessionKey]);
    expect((await published(runtime))?.controller).toMatchObject(WINDOWS_PC);
  });

  it('keeps shells with other ids or paths apart', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec });
    await runtime.start({ key: terminalKey(LOCAL_HOST_REF, 'project-a:task-a:leaf-2'), spec });
    await runtime.start({
      key: terminalKey(LOCAL_HOST_REF, 'project-a:task-a:leaf-1', '/elsewhere'),
      spec,
    });
    expect(spawner.processes).toHaveLength(3);
  });

  it('replays earlier output to a desktop that joins late, and then sends it new output', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec, viewer: WINDOWS_PC });
    spawner.processes[0]!.emitData('before\n');

    const log = runtime.outputLog(sameKey);
    expect(await text(runtime, sameKey)).toBe('before\n');
    const received: unknown[] = [];
    const unsubscribe = await log.subscribe((update) => received.push(update));
    spawner.processes[0]!.emitData('after\n');

    expect(JSON.stringify(received)).toContain('after');
    unsubscribe();
  });

  it('keeps an attached desktop connected across a restart of the shell', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec });
    const generations: number[] = [];
    const unsubscribe = await runtime
      .outputLog(sameKey)
      .subscribe((update) => generations.push(update.generation));
    spawner.processes[0]!.emitData('first run\n');
    spawner.processes[0]!.emitExit();

    await runtime.start({ key, spec });
    spawner.processes[1]!.emitData('second run\n');

    expect(generations).toHaveLength(2);
    // A new generation makes the follower fetch a snapshot instead of appending.
    expect(generations[1]).toBeGreaterThan(generations[0]!);
    expect(await text(runtime, key)).toBe('second run\n');
    unsubscribe();
  });

  it('settles on one size with two desktops attached', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec, viewer: WINDOWS_PC });
    await runtime.start({ key: sameKey, spec: { ...spec, cols: 60 }, viewer: MACBOOK });

    expect(runtime.resize(sameKey, 60, 20, MACBOOK)).toEqual({ success: true, data: undefined });
    expect(runtime.resize(key, 100, 50, WINDOWS_PC)).toEqual({ success: true, data: undefined });
    expect(runtime.resize(sameKey, 61, 21, MACBOOK)).toEqual({ success: true, data: undefined });

    expect(spawner.processes[0]!.resizes).toEqual([{ cols: 100, rows: 50 }]);
    expect(await published(runtime)).toMatchObject({ cols: 100, rows: 50, controller: WINDOWS_PC });
  });

  it('moves control and size together on takeover', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec, viewer: WINDOWS_PC });

    expect(runtime.takeControl({ key: sameKey, viewer: MACBOOK, cols: 60, rows: 20 }).success).toBe(
      true
    );
    runtime.resize(key, 100, 50, WINDOWS_PC);

    expect(spawner.processes[0]!.resizes).toEqual([{ cols: 60, rows: 20 }]);
    expect(await published(runtime)).toMatchObject({
      cols: 60,
      rows: 20,
      controller: { ...MACBOOK, since: 1_001 },
    });
  });

  it('publishes a takeover as one update with a newer since, even if the clock goes back', async () => {
    const clock = createManualClock();
    const now = vi.spyOn(clock, 'now').mockReturnValue(5_000);
    const { runtime } = setup({ clock });
    await runtime.start({ key, spec, viewer: WINDOWS_PC });
    const lease = runtime.sessionsHost.acquireState(undefined, 'list');
    const source = await lease.ready();
    const snapshots: Promise<unknown>[] = [];
    const unsubscribe = await source.subscribe(() => snapshots.push(published(runtime)));
    const update = (viewer: typeof MACBOOK, cols: number, since: number) =>
      expect.objectContaining({ cols, rows: 20, controller: { ...viewer, since } });

    runtime.takeControl({ key, viewer: MACBOOK, cols: 60, rows: 20 });
    await vi.waitFor(() => expect(snapshots).toHaveLength(1));
    now.mockReturnValue(10);
    runtime.takeControl({ key, viewer: WINDOWS_PC, cols: 80, rows: 20 });
    await vi.waitFor(() => expect(snapshots).toHaveLength(2));

    expect(await Promise.all(snapshots)).toEqual([
      update(MACBOOK, 60, 5_001),
      update(WINDOWS_PC, 80, 5_002),
    ]);
    unsubscribe();
    await lease.release();
  });

  it('publishes the size of the restarted shell, not the size of the one before', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec, viewer: WINDOWS_PC });
    runtime.resize(key, 100, 50, WINDOWS_PC);
    spawner.processes[0]!.emitExit();
    await runtime.start({ key, spec: { ...spec, cols: 60, rows: 20 }, viewer: MACBOOK });

    expect(spawner.specs[1]).toMatchObject({ cols: 60, rows: 20 });
    expect(await published(runtime)).toMatchObject({ cols: 60, rows: 20, controller: MACBOOK });
  });

  it('keeps control across a restart of the shell, and drops it when the shell is killed', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec, viewer: WINDOWS_PC });
    spawner.processes[0]!.emitExit();
    await runtime.start({ key, spec });
    expect((await published(runtime))?.controller).toMatchObject(WINDOWS_PC);

    await runtime.kill(key);
    await runtime.start({ key, spec });
    expect((await published(runtime))?.controller).toBeNull();
  });

  it('lets a client without a viewer id resize only while nobody has control', async () => {
    const { runtime, spawner } = setup();
    await runtime.start({ key, spec });
    expect((await published(runtime))?.controller).toBeNull();
    runtime.resize(key, 70, 20);
    expect(await published(runtime)).toMatchObject({ cols: 70, rows: 20, controller: null });

    runtime.resize(sameKey, 90, 30, MACBOOK);
    expect(runtime.resize(key, 71, 21).success).toBe(true);

    expect(spawner.processes[0]!.resizes.at(-1)).toEqual({ cols: 90, rows: 30 });
    expect(await published(runtime)).toMatchObject({ cols: 90, controller: MACBOOK });
  });

  it('reports not-found when taking over a shell that is not running', async () => {
    const { runtime } = setup();
    const input = { key, viewer: MACBOOK, cols: 60, rows: 20 };
    expect(runtime.takeControl(input)).toMatchObject({ error: { type: 'not-found' } });
  });

  it('without session control, applies every resize and publishes no controller', async () => {
    const { runtime } = setup({ sessionControl: false, images: undefined });
    await runtime.start({ key, spec, viewer: WINDOWS_PC });
    runtime.resize(key, 60, 20, MACBOOK);

    expect(await published(runtime)).toMatchObject({ cols: 60, rows: 20 });
    expect(await published(runtime)).not.toHaveProperty('controller');
    expect(runtime.takeControl({ key, viewer: MACBOOK, cols: 1, rows: 1 })).toMatchObject({
      error: { type: 'terminal-runtime-error' },
    });
    expect(await runtime.uploadImage(key, png)).toMatchObject({
      error: { type: 'upload-unavailable' },
    });
  });

  it('stores an image for a running shell and removes it with the shell', async () => {
    const { runtime } = setup();
    expect(await runtime.uploadImage(key, png)).toMatchObject({ error: { type: 'not-found' } });
    await runtime.start({ key, spec });
    const stored = await runtime.uploadImage(sameKey, png);
    if (!stored.success) throw new Error(stored.error.message);
    await expect(access(stored.data.path)).resolves.toBeUndefined();

    await runtime.kill(key);

    await expect(access(stored.data.path)).rejects.toThrow('ENOENT');
  });

  it('leaves nothing behind when the shell is killed during an upload', async () => {
    const { runtime } = setup();
    await runtime.start({ key, spec });
    let finish: (data: Uint8Array) => void = () => {};
    const bytes = new Promise<Uint8Array>((resolve) => (finish = resolve));
    const upload = runtime.uploadImage(key, { mimeType: 'image/png', bytes: () => bytes });

    await runtime.kill(key);
    finish(PNG);

    expect(await upload).toMatchObject({ error: { type: 'not-found' } });
    expect(await readdir(images)).toEqual([]);
  });

  // The runtime never uses tmux on Windows.
  describe.skipIf(process.platform === 'win32')('with tmux', () => {
    it('attaches every desktop to one tmux session', async () => {
      const tmux = fakeTmux();
      const first = setup({ exec: tmux.exec });
      await first.runtime.start({ key, spec: { ...spec, tmux: true } });
      const second = setup({ exec: tmux.exec });
      await second.runtime.start({ key: sameKey, spec: { ...spec, tmux: true } });

      const name = makeTmuxSessionName('terminal:leaf-1', 'repo');
      expect(shellLine(first.spawner)).toContain(name);
      expect(shellLine(second.spawner)).toContain(name);
    });

    it('attaches to a shell started before the upgrade, and kills it', async () => {
      const tmux = fakeTmux({ old: 'v1\0remote:box\0posix:/repo:project-c:task-c:leaf-1' });
      const { runtime, spawner } = setup({ exec: tmux.exec });
      await runtime.start({ key, spec: { ...spec, tmux: true } });
      expect(shellLine(spawner)).toContain('attach-session -t');
      expect(shellLine(spawner)).toContain('=old');

      await runtime.kill(sameKey);
      expect(tmux.killed).toEqual(['old']);
    });

    it('kills old and new sessions of a deleted task, and no others', async () => {
      const tmux = fakeTmux({
        shell: 'v1\0local:local\0posix:/repo:project-a:task-a:leaf-1',
        duplicate: 'terminal:leaf-1',
        agent: 'conversation:leaf-2',
        'other-shell': 'terminal:leaf-3',
        'same-ending': 'another:tool:with:leaf-1',
      });
      const { runtime } = setup({ exec: tmux.exec });
      await runtime.killTmuxSessions({
        sessionIdentities: ['project-a:task-a:leaf-1', 'project-a:task-a:leaf-2'],
      });
      expect(tmux.killed.sort()).toEqual(['agent', 'duplicate', 'shell']);
    });

    it('lists surviving shells again after a restart, so they can be killed', async () => {
      const tmux = fakeTmux();
      const survivors = createMemoryKeyValueStore();
      const before = setup({ exec: tmux.exec, survivors });
      await before.runtime.start({
        key,
        spec: { ...spec, tmux: true, env: { SECRET: 'hunter2' } },
        viewer: WINDOWS_PC,
      });
      const gone = terminalKey(LOCAL_HOST_REF, 'project-a:task-a:leaf-9');
      await before.runtime.start({ key: gone, spec: { ...spec, tmux: true } });
      expect(JSON.stringify(await survivors.getAll())).not.toContain('hunter2');
      const image = await before.runtime.uploadImage(key, png);
      before.runtime.dispose();
      tmux.sessions.set('kept', 'terminal:leaf-1');

      const after = setup({ exec: tmux.exec, survivors });
      await after.runtime.restore();

      expect(await sessions(after.runtime)).toEqual({
        [sessionKey]: expect.objectContaining({ key, status: 'running', controller: null }),
      });
      expect(after.spawner.processes).toHaveLength(1);
      if (!image.success) throw new Error(image.error.message);
      await expect(access(image.data.path)).resolves.toBeUndefined();

      await after.runtime.kill(sameKey);
      expect(tmux.killed).toEqual(['kept']);
      expect(await survivors.getAll()).toEqual({ success: true, data: {} });
      await expect(access(image.data.path)).rejects.toThrow('ENOENT');
    });

    it('keeps its record of a shell when tmux cannot be asked', async () => {
      const tmux = fakeTmux();
      const survivors = createMemoryKeyValueStore();
      const before = setup({ exec: tmux.exec, survivors });
      await before.runtime.start({ key, spec: { ...spec, tmux: true } });
      before.runtime.dispose();

      const after = setup({ exec: tmux.exec, survivors });
      tmux.exec.exec.mockRejectedValueOnce(new Error('timed out'));
      await after.runtime.restore();
      expect(await sessions(after.runtime)).toEqual({});

      tmux.sessions.set('kept', 'terminal:leaf-1');
      await expect(after.runtime.kill(key)).resolves.toMatchObject({ success: true });
      expect(tmux.killed).toEqual(['kept']);
    });
  });
});

function terminalKey(host: HostRef, id: string, path = '/repo'): TerminalKey {
  const parsed = parseAbsolute(path, { profile: { style: 'posix' } });
  if (!parsed.success) throw new Error(parsed.error.message);
  return { workspace: hostFileRef(host, parsed.data), id };
}

/** A tmux server that only knows the sessions it is given: name to identity. */
function fakeTmux(initial: Record<string, string> = {}) {
  const sessions = new Map(Object.entries(initial));
  const killed: string[] = [];
  const exec = vi.fn(async (_file: string, args: string[] = []) => {
    if (args.includes('kill-session')) {
      const name = args.at(-1)!.slice(1);
      if (!sessions.delete(name)) throw new Error('no such session');
      killed.push(name);
      return { stdout: '', stderr: '' };
    }
    const lines = [...sessions].map(([name, identity]) => {
      const encoded = Buffer.from(JSON.stringify({ version: 1, identity })).toString('base64url');
      return `${name}\t42\tv1:${encoded}\t7\n`;
    });
    return { stdout: lines.join(''), stderr: '' };
  });
  const context = {
    root: '',
    supportsLocalSpawn: true,
    exec,
    execStreaming: vi.fn(async () => ({ exitCode: 0 })),
    dispose: vi.fn(),
  } satisfies IExecutionContext;
  return { sessions, killed, exec: context };
}

function shellLine(spawner: FakePtySpawner): string {
  return JSON.stringify(spawner.specs.at(-1)?.invocation);
}

async function text(runtime: TerminalsRuntime, terminal: TerminalKey): Promise<string> {
  const { data } = await runtime.outputLog(terminal).snapshot();
  return (data as { text: string }).text;
}

async function published(runtime: TerminalsRuntime): Promise<TerminalSessionState | undefined> {
  return (await sessions(runtime))[sessionKey];
}

async function sessions(runtime: TerminalsRuntime): Promise<Record<string, TerminalSessionState>> {
  const lease = runtime.sessionsHost.acquireState(undefined, 'list');
  try {
    const source = await lease.ready();
    return (await source.snapshot()).data as Record<string, TerminalSessionState>;
  } finally {
    await lease.release();
  }
}

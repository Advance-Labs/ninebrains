import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IExecutionContext } from '#primitives/exec/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- regression exercises the real execution-error adapter behind IExecutionContext; production PTY code imports only the primitive
import { createBoundExec } from '#services/exec/api/bound-exec';
// oxlint-disable-next-line emdash/core-module-boundaries -- tests distinguish wrapped execution errors from raw execFile errors at the same primitive boundary
import { ExecError } from '#services/exec/api/types';
import {
  findTmuxSessionNames,
  findTmuxSessionNamesByIdentity,
  listTmuxSessionActivity,
  matchTmuxSessions,
  parseTmuxSessionActivity,
  resolveTmuxSession,
  tmuxIdentityActivityKey,
} from './tmux';
import {
  buildTmuxShellLine,
  DEFAULT_TMUX_HISTORY_LIMIT,
  killTmuxSession,
  tmuxForwardedEnvKeys,
} from './tmux-commands';
import {
  decodeLegacyTmuxSessionName,
  isTmuxSessionOf,
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  parseTmuxSessionIdentity,
  requestedTmuxIdentities,
  tmuxSessionIdentity,
} from './tmux-identity';
import { tmuxArgs } from './tmux-socket';

const TMUX_AVAILABLE = spawnSync('tmux', ['-V']).status === 0;

describe('tmux session naming', () => {
  it('creates deterministic readable names while preserving the legacy codec', () => {
    const identity = 'project:task:terminal';
    const name = makeTmuxSessionName(identity, 'Fix login.flow: now');

    expect(name).toBe(makeTmuxSessionName(identity, 'Fix login.flow: now'));
    expect(name).not.toBe(makeTmuxSessionName('other:task:terminal', 'Fix login.flow: now'));
    expect(name).toMatch(/^fix-login-flow-now-[a-f0-9]{10}$/);
    expect(makeTmuxSessionName(identity, ':...:')).toMatch(/^session-[a-f0-9]{10}$/);

    const legacyName = makeLegacyTmuxSessionName(identity);
    expect(decodeLegacyTmuxSessionName(legacyName)).toBe(identity);
    expect(decodeLegacyTmuxSessionName(name)).toBeNull();
  });

  it('keeps the hash suffix when a long label is truncated', () => {
    const identity = 'project:task:terminal';
    const short = makeTmuxSessionName(identity, 'short');
    const long = makeTmuxSessionName(identity, 'x'.repeat(200));

    expect(long.length).toBeLessThanOrEqual(48);
    expect(long.slice(-10)).toBe(short.slice(-10));
  });

  it('keeps readable Unicode while stripping tmux separators', () => {
    expect(makeTmuxSessionName('identity', 'Über café.日本: ready')).toMatch(
      /^über-café-日本-ready-[a-f0-9]{10}$/u
    );
  });
});

const LEGACY_TERMINAL = 'v1\0local:local\0posix:/home/me/repo:project-a:task-a:leaf-1';
const LEGACY_CONVERSATION = 'project-a:task-a:leaf-1';

describe('tmux session identity', () => {
  it.each([
    ['terminal:leaf-1', { kind: 'terminal', id: 'leaf-1' }],
    ['conversation:leaf-1', { kind: 'conversation', id: 'leaf-1' }],
    [LEGACY_TERMINAL, { kind: 'terminal', id: 'leaf-1' }],
    ['v1\0remote:box\0win32:c:/repo:p:t:leaf-1', { kind: 'terminal', id: 'leaf-1' }],
    [LEGACY_CONVERSATION, { kind: 'conversation', id: 'leaf-1' }],
    ['leaf-1', null],
    ['project:leaf-1', null],
    ['a:b:c:leaf-1', null],
    ['project:task:', null],
    ['::leaf-1', null],
    ['terminal:', null],
  ])('reads %j', (identity, expected) => {
    expect(parseTmuxSessionIdentity(identity)).toEqual(expected);
  });

  it('takes a task-scoped kill request to mean a terminal or a conversation', () => {
    expect(requestedTmuxIdentities(LEGACY_CONVERSATION)).toEqual([
      { kind: 'terminal', id: 'leaf-1' },
      { kind: 'conversation', id: 'leaf-1' },
    ]);
    expect(requestedTmuxIdentities(LEGACY_TERMINAL)).toEqual([{ kind: 'terminal', id: 'leaf-1' }]);
    expect(requestedTmuxIdentities('leaf-1')).toEqual([]);
  });

  it('never treats a terminal and a conversation with one id as the same', () => {
    const terminal = { kind: 'terminal', id: 'leaf-1' } as const;
    expect(isTmuxSessionOf('conversation:leaf-1', terminal)).toBe(false);
    expect(isTmuxSessionOf(LEGACY_CONVERSATION, terminal)).toBe(false);
    expect(isTmuxSessionOf(LEGACY_TERMINAL, terminal)).toBe(true);
  });
});

describe('matchTmuxSessions', () => {
  const session = (name: string, identity: string | null, activity = 1) => ({
    name,
    identity,
    activity,
    serverPid: 1,
  });
  const query = {
    identity: tmuxSessionIdentity('terminal', 'leaf-1'),
    aliases: [LEGACY_TERMINAL],
    label: 'repo',
  };
  const names = (sessions: ReturnType<typeof session>[], q: typeof query = query) =>
    matchTmuxSessions(sessions, q).map((match) => match.session.name);

  it('finds a shell from before the upgrade, also one another desktop started', () => {
    const other = 'v1\0remote:box\0posix:/home/me/repo:project-b:task-b:leaf-1';
    expect(names([session('own', LEGACY_TERMINAL)])).toEqual(['own']);
    expect(names([session('other', other)])).toEqual(['other']);
  });

  it('finds a shell named in base64, without adding metadata to it', () => {
    const name = makeLegacyTmuxSessionName(LEGACY_TERMINAL);
    expect(matchTmuxSessions([session(name, null)], query)).toEqual([
      { session: session(name, null), writeIdentity: false },
    ]);
  });

  it('prefers the current identity, then its own old one, then the most recent', () => {
    const other = (project: string) => `v1\0remote:x\0posix:/repo:${project}:t:leaf-1`;
    expect(
      names([
        session('older', other('b'), 5),
        session('newer', other('c'), 9),
        session('own', LEGACY_TERMINAL, 2),
        session('current', query.identity, 1),
      ])
    ).toEqual(['current', 'own', 'newer', 'older']);
  });

  it('ignores sessions that only end in the same id', () => {
    expect(
      names([
        session('conversation', 'conversation:leaf-1'),
        session('older-conversation', LEGACY_CONVERSATION),
        session('bare', 'leaf-1'),
        session('foreign', 'some:other:tool:leaf-1'),
        session('suffix', 'terminal:xleaf-1'),
        session('leaf-1', null),
      ])
    ).toEqual([]);
  });

  it('finds an agent from before the upgrade by conversation id', () => {
    const agent = {
      identity: tmuxSessionIdentity('conversation', 'leaf-1'),
      aliases: ['project-b:task-b:leaf-1'],
      label: 'repo',
    };
    expect(
      names([session('agent', LEGACY_CONVERSATION), session('shell', LEGACY_TERMINAL)], agent)
    ).toEqual(['agent']);
  });
});

describe('resolveTmuxSession', () => {
  it('prefers metadata so a renamed session remains attachable', async () => {
    const identity = 'project:task:terminal';
    const encoded = Buffer.from(JSON.stringify({ version: 1, identity }), 'utf8').toString(
      'base64url'
    );
    const exec = vi.fn(async () => ({
      stdout: `renamed\t42\tv1:${encoded}\n`,
      stderr: '',
    }));

    await expect(
      resolveTmuxSession(stubExecContext(exec), { identity, label: 'new-label' })
    ).resolves.toEqual({
      name: 'renamed',
      exists: true,
      writeIdentity: true,
      serverState: 'running',
      serverPid: null,
    });
  });

  it('falls back to the exact legacy name without backfilling metadata', async () => {
    const identity = 'project:task:terminal';
    const legacyName = makeLegacyTmuxSessionName(identity);
    const exec = vi.fn(async () => ({
      stdout: `${legacyName}\t42\t\n${legacyName}-sibling\t43\t\n`,
      stderr: '',
    }));

    await expect(
      resolveTmuxSession(stubExecContext(exec), { identity, label: 'workspace' })
    ).resolves.toEqual({
      name: legacyName,
      exists: true,
      writeIdentity: false,
      serverState: 'running',
      serverPid: null,
    });
  });
});

describe('buildTmuxShellLine', () => {
  it('uses exact targets and POSIX quoting', () => {
    const line = buildTmuxShellLine('workspace-$12', 'printf "$HOME"', 'project:task:leaf');

    expect(line).toContain('has-session -t');
    expect(line).toContain('attach-session -t');
    expect(line).toContain('new-session -d -s');
    expect(line).toContain('=workspace-$12');
    expect(line).not.toContain('"workspace-$12"');
  });

  it('configures the embedded session and hides tmux chrome from the pane', () => {
    const line = buildTmuxShellLine('workspace', 'sleep 1', 'project:task:leaf');

    expect(line).toContain('mouse on');
    // Without it tmux strips agents' OSC 8 links before xterm.js can make them clickable.
    expect(line).toContain('xterm*:hyperlinks');
    expect(line).toContain('history-limit');
    // The status line is tmux naming itself inside a pane the user opened to see an agent.
    expect(line).toContain('status off');
  });

  it("runs every tmux command on the app's own socket, never the user's default server", () => {
    const line = buildTmuxShellLine('workspace-abc', 'agent run', 'project:task:terminal');

    // Every verb in the line is socket-scoped; a bare `tmux ` would address the default
    // server, which is the shared-blast-radius bug this socket exists to end.
    for (const verb of ['has-session', 'new-session', 'set-option', 'attach-session']) {
      expect(line).toContain(`tmux -L ninebrains`);
      expect(line).not.toMatch(new RegExp(`(?<!-L ninebrains )(?<!\\w)tmux ${verb}`, 'u'));
    }
  });

  // Regression: tmux gives a new session the *server's* global environment, frozen when the
  // server first started - not the client's. Without forwarding, every pane after the first
  // inherits pane #1's EMDASH_PTY_ID, so every provider hook reports under pane #1 and no
  // other conversation ever shows a working spinner or status dot.
  it('forwards the per-pane environment into the new session by name, never by value', () => {
    const line = buildTmuxShellLine('workspace', 'agent run', undefined, undefined, [
      'EMDASH_HOOK_NONCE',
      'EMDASH_PTY_ID',
    ]);

    expect(line).toContain('-e EMDASH_PTY_ID="$EMDASH_PTY_ID"');
    // Names only. This line is the argv of a /bin/sh that outlives the pane, and on Linux
    // that argv is world-readable, so a resolved nonce here would be a credential leak.
    expect(line).toContain('-e EMDASH_HOOK_NONCE="$EMDASH_HOOK_NONCE"');
    expect(line).toContain('new-session -d -e ');
  });

  it('falls back to a plain spawn where new-session -e is unsupported (tmux < 3.2)', () => {
    const line = buildTmuxShellLine('workspace', 'agent run', undefined, undefined, [
      'EMDASH_PTY_ID',
    ]);

    // Debian 11 and Ubuntu 20.04 ship tmux 3.0-3.1c, where -e is a usage error. Losing the
    // spinner is a bug; failing to open the pane at all is a dead app.
    expect(line).toContain('|| tmux -L ninebrains -u new-session -d -s');
  });

  it('adds no -e clause, and no fallback, when there is nothing to forward', () => {
    const line = buildTmuxShellLine('workspace', 'agent run');

    expect(line).not.toContain('-e ');
    expect(line.match(/new-session/gu)).toHaveLength(1);
  });

  const limits = {
    GH_CONFIG_DIR: '/x',
    GH_TOKEN: 't',
    GITHUB_TOKEN: '',
    GIT_SSH_COMMAND: 'ssh',
    SSH_AUTH_SOCK: '',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  };

  it('forwards the H-05 agent limits, by name, only when the app marks the env', () => {
    expect(tmuxForwardedEnvKeys(limits)).toEqual([]);
    const keys = tmuxForwardedEnvKeys({ ...limits, NB_TMUX_FORWARD_AGENT_ENV: '1' });
    expect(keys).toEqual(Object.keys(limits).sort());
    const line = buildTmuxShellLine('workspace', 'agent run', undefined, undefined, keys);
    for (const key of keys) expect(line).toContain(`-e ${key}="$${key}"`);
  });

  it('forwards only the app-owned per-pane keys, ignoring the inherited shell', () => {
    expect(
      tmuxForwardedEnvKeys({
        EMDASH_PTY_ID: 'pty',
        EMDASH_HOOK_NONCE: 'nonce',
        AI_AGENT: 'claude',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: 'emdash',
        PATH: '/usr/bin',
        HOME: '/Users/x',
        EMDASH_UNSET: undefined,
      })
    ).toEqual([
      'AI_AGENT',
      'EMDASH_HOOK_NONCE',
      'EMDASH_PTY_ID',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
    ]);
  });

  it('applies the requested scrollback limit, and a sane default when none is given', () => {
    expect(buildTmuxShellLine('w', 'cmd', undefined, 500)).toContain('history-limit 500');
    expect(buildTmuxShellLine('w', 'cmd')).toContain(`history-limit ${DEFAULT_TMUX_HISTORY_LIMIT}`);
  });

  it('clamps a limit tmux could not parse, so the option cannot silently fail', () => {
    // The value lands in the shell line as a bare word under `|| true`, so a NaN would
    // configure nothing and say nothing.
    expect(buildTmuxShellLine('w', 'cmd', undefined, Number.NaN)).toContain(
      `history-limit ${DEFAULT_TMUX_HISTORY_LIMIT}`
    );
    expect(buildTmuxShellLine('w', 'cmd', undefined, -5)).toContain('history-limit 0');
    expect(buildTmuxShellLine('w', 'cmd', undefined, 12.7)).toContain('history-limit 12');
  });

  it.skipIf(!TMUX_AVAILABLE)(
    'creates metadata-backed sessions and reattaches legacy sessions without replacing them',
    async () => {
      const cwd = await mkdtemp('/tmp/emdash-tmux-');
      const env = { ...process.env, TMUX_TMPDIR: cwd };
      const shell = createBoundExec({ file: '/bin/sh', cwd, env });
      const tmux = createBoundExec({ file: 'tmux', cwd, env });
      const ctx = stubExecContext((_file, args) => tmux.exec(args ?? []));
      const identity = 'project:task:terminal';

      try {
        const created = await resolveTmuxSession(ctx, { identity, label: 'Fix login' });
        await shell
          .exec(['-c', buildTmuxShellLine(created.name, 'sleep 30', identity)])
          .catch(() => {});

        await expect(
          resolveTmuxSession(ctx, { identity, label: 'renamed-workspace' })
        ).resolves.toMatchObject({ name: created.name, exists: true });
        await tmux.exec(tmuxArgs(['rename-session', '-t', `=${created.name}`, 'manually-renamed']));
        await expect(
          resolveTmuxSession(ctx, { identity, label: 'renamed-workspace' })
        ).resolves.toMatchObject({ name: 'manually-renamed', exists: true });
        await tmux.exec(tmuxArgs(['kill-session', '-t', '=manually-renamed']));

        const legacyName = makeLegacyTmuxSessionName(identity);
        await tmux.exec(tmuxArgs(['new-session', '-d', '-s', legacyName, 'sleep 30']));
        const before = await tmux.exec(
          tmuxArgs(['display-message', '-p', '-t', `=${legacyName}`, '#{pane_pid}'])
        );
        const legacy = await resolveTmuxSession(ctx, { identity, label: 'Fix login' });
        await shell.exec(['-c', buildTmuxShellLine(legacy.name, 'exit 99')]).catch(() => {});
        const after = await tmux.exec(
          tmuxArgs(['display-message', '-p', '-t', `=${legacyName}`, '#{pane_pid}'])
        );
        const sessions = await tmux.exec(tmuxArgs(['list-sessions', '-F', '#{session_name}']));

        // serverPid is the live server's pid, so match identity rather than exact shape.
        expect(legacy).toMatchObject({
          name: legacyName,
          exists: true,
          writeIdentity: false,
          serverState: 'running',
        });
        expect(after.stdout).toBe(before.stdout);
        expect(sessions.stdout.trim().split('\n')).toEqual([legacyName]);

        await tmux.exec(tmuxArgs(['kill-session', '-t', `=${legacyName}`]));
        const prefixIdentity = 'project:task:prefix-target';
        const prefixName = makeTmuxSessionName(prefixIdentity, 'prefix');
        await tmux.exec(tmuxArgs(['new-session', '-d', '-s', `${prefixName}-sibling`, 'sleep 30']));
        const missingExact = await resolveTmuxSession(ctx, {
          identity: prefixIdentity,
          label: 'prefix',
        });
        await shell
          .exec(['-c', buildTmuxShellLine(missingExact.name, 'sleep 30', prefixIdentity)])
          .catch(() => {});
        const exactSessions = await tmux.exec(tmuxArgs(['list-sessions', '-F', '#{session_name}']));
        expect(exactSessions.stdout.trim().split('\n').sort()).toEqual(
          [prefixName, `${prefixName}-sibling`].sort()
        );
      } finally {
        await tmux.exec(tmuxArgs(['kill-server'])).catch(() => {});
        await rm(cwd, { recursive: true, force: true });
      }
    }
  );
});

describe('parseTmuxSessionActivity', () => {
  it('parses session activity timestamps as milliseconds', () => {
    const identity = 'project:task:leaf';
    const encoded = Buffer.from(JSON.stringify({ version: 1, identity }), 'utf8').toString(
      'base64url'
    );
    const parsed = parseTmuxSessionActivity(
      `one\t1710000000\tv1:${encoded}\ntwo\t1710000005\t\ninvalid\n`
    );

    expect(parsed).toEqual(
      new Map([
        ['one', 1_710_000_000_000],
        [tmuxIdentityActivityKey(identity), 1_710_000_000_000],
        ['two', 1_710_000_005_000],
      ])
    );
  });
});

describe('listTmuxSessionActivity', () => {
  it('runs one tmux list-sessions command', async () => {
    const exec = vi.fn(async () => ({ stdout: 'name\t42\t\n', stderr: '' }));
    const ctx = stubExecContext(exec);

    const activity = await listTmuxSessionActivity(ctx);

    expect(exec).toHaveBeenCalledWith('tmux', [
      '-L',
      'ninebrains',
      '-u',
      'list-sessions',
      '-F',
      '#{session_name}\t#{session_activity}\t#{@emdash_identity}\t#{pid}',
    ]);
    expect(activity).toEqual(new Map([['name', 42_000]]));
  });

  it('returns an empty map when no tmux server is running', async () => {
    const exec = vi.fn(async () => {
      throw { exitCode: 1, stderr: 'no server running' };
    });

    await expect(listTmuxSessionActivity(stubExecContext(exec))).resolves.toEqual(new Map());
  });

  it('returns an empty map when no tmux server is running (execFile error shape)', async () => {
    const exec = vi.fn(async () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'no server running' });
    });

    await expect(listTmuxSessionActivity(stubExecContext(exec))).resolves.toEqual(new Map());
  });

  it('returns an empty map for the macOS missing-socket error', async () => {
    const exec = vi.fn(async () => {
      throw {
        exitCode: 1,
        stderr: 'error connecting to /private/tmp/tmux-501/default (No such file or directory)',
      };
    });

    await expect(listTmuxSessionActivity(stubExecContext(exec))).resolves.toEqual(new Map());
  });

  it('returns an empty map when tmux is not installed (spawn failure)', async () => {
    const exec = vi.fn(async () => {
      throw Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' });
    });

    await expect(listTmuxSessionActivity(stubExecContext(exec))).resolves.toEqual(new Map());
  });

  it('returns an empty map when BoundExec wraps a missing tmux executable', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'emdash-tmux-missing-'));
    try {
      const bound = createBoundExec({ file: join(cwd, 'missing-tmux'), cwd });
      const ctx = stubExecContext((_file, args) => bound.exec(args ?? []));

      await expect(listTmuxSessionActivity(ctx)).resolves.toEqual(new Map());
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('returns an empty map for a shell command-not-found exit', async () => {
    const exec = vi.fn(async () => {
      throw new ExecError('tmux', [], 127, '', 'tmux: command not found');
    });

    await expect(listTmuxSessionActivity(stubExecContext(exec))).resolves.toEqual(new Map());
  });

  it.each([
    new ExecError('tmux', [], null, '', 'Timed out after 50ms'),
    new ExecError('tmux', [], null, '', 'Timed out: session not found'),
    Object.assign(new Error('spawn tmux EACCES'), { code: 'EACCES' }),
    new ExecError('tmux', [], null, '', 'spawn tmux EACCES', {
      cause: Object.assign(new Error('Permission denied'), { code: 'EACCES' }),
    }),
    Object.assign(new Error('Command failed'), { code: 2, stderr: 'configuration file not found' }),
  ])('rethrows execution failures instead of treating them as missing tmux: %s', async (error) => {
    const exec = vi.fn(async () => {
      throw error;
    });

    await expect(listTmuxSessionActivity(stubExecContext(exec))).rejects.toBe(error);
  });

  it('rethrows unexpected failures', async () => {
    const exec = vi.fn(async () => {
      throw Object.assign(new Error('Command failed'), { code: 2, stderr: 'server crashed' });
    });

    await expect(listTmuxSessionActivity(stubExecContext(exec))).rejects.toThrow('Command failed');
  });
});

function stubExecContext(exec: IExecutionContext['exec']): IExecutionContext {
  return {
    root: undefined,
    supportsLocalSpawn: false,
    exec,
    async execStreaming() {
      return { exitCode: 0 };
    },
    dispose() {},
  };
}

describe('end-to-end against a real tmux server', () => {
  it.skipIf(!TMUX_AVAILABLE)('attaches to and kills sessions from before the upgrade', async () => {
    const cwd = await mkdtemp('/tmp/nb-e2e-identity-');
    const { TMUX: _tmux, TMUX_PANE: _tmuxPane, ...inherited } = process.env;
    // No UTF-8 locale, as in a service: tmux must still report its sessions in full.
    const { LANG: _lang, LC_ALL: _lcAll, LC_CTYPE: _lcCtype, ...withoutLocale } = inherited;
    const env = { ...withoutLocale, TMUX_TMPDIR: cwd };
    const shell = createBoundExec({ file: '/bin/sh', cwd, env });
    const tmux = createBoundExec({ file: 'tmux', cwd, env });
    const ctx = stubExecContext((_file, args) => tmux.exec(args ?? []));
    // Attaching fails without a terminal, after the session is created and configured.
    const spawn = (name: string, identity?: string) =>
      shell.exec(['-c', buildTmuxShellLine(name, 'sleep 60', identity)]).catch(() => {});
    const query = {
      identity: tmuxSessionIdentity('terminal', 'leaf-1'),
      aliases: [LEGACY_TERMINAL],
      label: 'repo',
    };
    try {
      await spawn(makeTmuxSessionName(LEGACY_TERMINAL, 'repo'), LEGACY_TERMINAL);
      await spawn('agent-with-same-id', LEGACY_CONVERSATION);
      await spawn('unrelated', 'terminal:leaf-2');

      const before = await resolveTmuxSession(ctx, query);
      expect(before).toMatchObject({
        name: makeTmuxSessionName(LEGACY_TERMINAL, 'repo'),
        exists: true,
        writeIdentity: true,
      });

      // Attaching moves the session to the shared identity instead of starting another one.
      await spawn(before.name, query.identity);
      expect(await findTmuxSessionNamesByIdentity(ctx, [query.identity])).toEqual(
        new Set([before.name])
      );
      // What a desktop sends when it deletes a task, whichever desktop's project id it has.
      expect(await findTmuxSessionNamesByIdentity(ctx, ['other:task:leaf-1'])).toEqual(
        new Set([before.name, 'agent-with-same-id'])
      );
      const shellNames = await findTmuxSessionNames(ctx, query);
      expect(shellNames).toEqual([before.name]);

      for (const name of shellNames) await killTmuxSession(ctx, name);
      const left = await tmux.exec(tmuxArgs(['list-sessions', '-F', '#{session_name}']));
      expect(left.stdout.trim().split('\n').sort()).toEqual(['agent-with-same-id', 'unrelated']);
    } finally {
      await tmux.exec(tmuxArgs(['kill-server'])).catch(() => {});
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(!TMUX_AVAILABLE)('applies the history limit on the app socket', async () => {
    const cwd = await mkdtemp('/tmp/nb-e2e-');
    // Inside a tmux pane (every Ninebrains agent session), $TMUX points a bare
    // `tmux list-sessions` at that live server and the "default socket is empty" check fails.
    const { TMUX: _tmux, TMUX_PANE: _tmuxPane, ...inherited } = process.env;
    const env = { ...inherited, TMUX_TMPDIR: cwd };
    const shell = createBoundExec({ file: '/bin/sh', cwd, env });
    const tmux = createBoundExec({ file: 'tmux', cwd, env });
    try {
      await shell
        .exec(['-c', buildTmuxShellLine('e2e-probe', 'sleep 60', 'p:t:e2e', 4321)])
        .catch(() => {});
      const limit = await tmux.exec(
        tmuxArgs(['show-options', '-t', '=e2e-probe:', 'history-limit'])
      );
      const names = await tmux.exec(tmuxArgs(['list-sessions', '-F', '#{session_name}']));
      expect(limit.stdout.trim()).toBe('history-limit 4321');
      expect(names.stdout.trim()).toBe('e2e-probe');
      // The socket really is separate: the default server in this TMUX_TMPDIR has nothing.
      const onDefault = await tmux
        .exec(['list-sessions'])
        .then(() => ({ stderr: '<unexpectedly succeeded>' }))
        .catch((error: { stderr?: string }) => error);
      expect(onDefault.stderr ?? '').toMatch(
        /no server running|failed to connect|error connecting/iu
      );
    } finally {
      await tmux.exec(tmuxArgs(['kill-server'])).catch(() => {});
      await rm(cwd, { recursive: true, force: true });
    }
  });

  // Regression (#169): the tmux server inherits the cwd of the first client that starts it.
  // If that is a task worktree, deleting the task leaves the server in a dead directory and
  // every later pane dies at startup, surfacing only as "can't find session".
  it.skipIf(!TMUX_AVAILABLE)(
    'does not pin the server to the first task worktree, and spawns panes in their own cwd',
    async () => {
      const root = await mkdtemp('/tmp/nb-e2e-cwd-');
      const first = join(root, 'first');
      const second = join(root, 'second');
      await mkdir(first);
      await mkdir(second);
      const { TMUX: _tmux, TMUX_PANE: _tmuxPane, ...inherited } = process.env;
      const env = { ...inherited, TMUX_TMPDIR: root };
      const tmux = createBoundExec({ file: 'tmux', cwd: root, env });
      const spawn = (name: string, cwd: string) =>
        createBoundExec({ file: '/bin/sh', cwd, env })
          .exec(['-c', buildTmuxShellLine(name, 'sleep 60', `p:t:${name}`)])
          .catch(() => {});
      try {
        await spawn('first', first);
        await rm(first, { recursive: true, force: true });
        await spawn('second', second);

        const panes = await tmux.exec(
          tmuxArgs(['list-panes', '-a', '-F', '#{session_name} #{pane_current_path}'])
        );
        expect(panes.stdout).toContain(`second ${await realpath(second)}`);
      } finally {
        await tmux.exec(tmuxArgs(['kill-server'])).catch(() => {});
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});

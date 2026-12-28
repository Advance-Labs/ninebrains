/**
 * F1 (H-05, SEC-49), with FACTORY_ENABLED on: what each local lane type receives. Everything is a
 * fake: a temp HOME with a fake global git credential helper, fake ssh keys and CLI logins, a
 * fake account. `git` runs with no system config, so no real keychain is ever consulted, and
 * `gh` is a script that mimics the real one's lookup order (env, config dir, keychain).
 * What cannot run offline is an `it.todo` at the end, and is listed in the plan's STATUS.md.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyGitCredentialsToEnv } from '@emdash/core/primitives/git-credentials/api';
import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import type { AcpStartInputWire } from '@emdash/core/runtimes/acp/api/client';
import { tmuxForwardedEnvKeys } from '@emdash/core/services/pty/api';
import { ok } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAutomationDeployment } from '@core/features/automations/node/deployment-builder';
import { buildLaneLaunch, type LaunchTarget } from '@core/features/brain/node/launch-config';
import { TuiConversationProvider } from '@core/features/conversations/node/tui-conversation-provider';
import { createConversationsWireController } from '@core/features/conversations/node/wire-controller';
import { buildUnattendedEnv } from '@core/features/exec-runs/api/node/run-env';
import { secretDenyPaths } from '@core/features/exec-runs/api/node/sandbox-settings';
import { buildSeatbeltProfile } from '@core/features/gates/node/capabilities/tests-sandbox';
import { createGitCredentialsService } from '@core/features/github/api/node/services/git-credentials-service';
import { GitCredentialServer } from '@core/features/github/node/services/git-credential-server';
import { offersChatUi } from '@core/primitives/agents/api';
import type { Conversation } from '@core/primitives/conversations/api';
import type { GitHubAccountSummary } from '@core/primitives/github/api';
import type { AgentGitCredentialsSetting } from '@core/primitives/project-settings/api';

vi.mock('@core/primitives/app-identity/api/fork-flags', async (original) => ({
  ...(await original<object>()),
  FACTORY_ENABLED: true,
}));

const PAT = 'github_pat_FAKE_fixture';
const OAUTH = 'gho_FAKE_fixture';
const AMBIENT = 'AMBIENT_FAKE_fixture';
const NO_LOGIN = 'ninebrains-no-github-login';

const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `nb-f1-${name}-`)));

// The app creates its empty `gh` config dir under HOME: never the real one.
beforeEach(() => void vi.stubEnv('HOME', temp('app-home')));

function write(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}

/** A HOME whose own git config would hand out a broader credential. */
function fakeHome(): Record<string, string> {
  const home = temp('home');
  write(
    join(home, '.gitconfig'),
    `[credential]\n\thelper = "!f() { echo username=op; echo password=${AMBIENT}; }; f"\n`
  );
  return { HOME: home, PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1' };
}

/** Async: the credential server answers on this process's event loop. */
function credentialFill(env: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    const git = spawn('git', ['credential', 'fill'], {
      cwd: tmpdir(),
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    });
    let out = '';
    git.stdout.on('data', (chunk) => (out += String(chunk)));
    git.on('close', () => resolve(out));
    git.stdin.end('protocol=https\nhost=github.com\n\n');
  });
}

/** A HOME where `gh` is logged in three ways: default config, `gh-admin` config, keychain. */
function fakeGh(): Record<string, string> {
  const env = fakeHome();
  const home = env.HOME!;
  write(join(home, '.config/gh/hosts.yml'), `    oauth_token: ${OAUTH}\n`);
  write(join(home, '.config/gh-admin/hosts.yml'), '    oauth_token: ADMIN_FAKE_fixture\n');
  write(join(home, 'fake-keychain'), 'KEYCHAIN_FAKE_fixture\n');
  const gh = write(
    join(home, 'bin/gh'),
    [
      '#!/bin/sh',
      '[ -n "$GH_TOKEN" ] && { echo "$GH_TOKEN"; exit 0; }',
      '[ -n "$GITHUB_TOKEN" ] && { echo "$GITHUB_TOKEN"; exit 0; }',
      'sed -n "s/.*oauth_token: //p" "${GH_CONFIG_DIR:-$HOME/.config/gh}/hosts.yml" 2>/dev/null | grep . && exit 0',
      'cat "$HOME/fake-keychain"',
      '',
    ].join('\n')
  );
  chmodSync(gh, 0o755);
  return { ...env, PATH: `${dirname(gh)}:${env.PATH}` };
}

const ghAuthToken = (env: Record<string, string>): string =>
  execFileSync('gh', ['auth', 'token'], { env }).toString().trim();

function expectEmptyGhConfig(dir: string | undefined): void {
  expect(statSync(dir!).isDirectory()).toBe(true);
  expect(readFileSync(join(dir!, 'hosts.yml'), 'utf8')).toBe('');
}

const hasGh = spawnSync('gh', ['--version']).status === 0;

const account: GitHubAccountSummary = {
  accountId: 'a1',
  host: 'github.com',
  login: 'nb-bot',
  avatarUrl: 'https://example.invalid/a.png',
  credentialSource: 'cli',
  isDefault: true,
};

const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const servers: GitCredentialServer[] = [];
afterEach(() => {
  servers.splice(0).forEach((server) => server.stop());
  vi.unstubAllEnvs();
});

function credentials(options: {
  token?: string;
  account?: GitHubAccountSummary | null;
  setting?: AgentGitCredentialsSetting;
}) {
  const resolveProjectGitHubAccount = async () => ({
    value: options.account === undefined ? account : options.account,
    provenance: { kind: 'set' as const },
  });
  const server = new GitCredentialServer({
    resolveProjectGitHubAccount,
    listAccounts: async () => [account],
    getToken: async () => ok(options.token ?? PAT),
    logger,
  });
  servers.push(server);
  return createGitCredentialsService({
    getAgentGitCredentialsSetting: async () => options.setting ?? 'effective-account',
    resolveProjectGitHubAccount,
    listAccounts: async () => [account],
    channels: server,
    logger,
  });
}

/** TUI agent sessions: Brain attended, plain task and Codex lanes all get this env. */
async function sessionFill(
  options: Parameters<typeof credentials>[0],
  agent = true
): Promise<string> {
  const spec = await credentials(options).resolveSessionSpec({
    projectId: 'p1',
    host: LOCAL_HOST_REF,
    agent,
  });
  return credentialFill(applyGitCredentialsToEnv(fakeHome(), spec));
}

describe('F1 git credential fill: attended, plain-task and Codex lanes', () => {
  it('serves the configured fine-grained PAT', async () => {
    expect(await sessionFill({})).toContain(`password=${PAT}`);
  });

  it.each([OAUTH, 'ghu_FAKE_fixture', 'ghp_FAKE_fixture'])(
    'never serves an app OAuth or classic token (%s), nor the ambient one',
    async (token) => {
      expect(await sessionFill({ token })).not.toContain('password=');
    }
  );

  it.each([
    ['no account', { account: null }],
    ['the system setting', { setting: 'system' as const }],
  ])('gives nothing with %s', async (_name, options) => {
    expect(await sessionFill(options)).not.toContain('password=');
  });

  it("leaves the user's own terminal on whatever account the project has", async () => {
    expect(await sessionFill({ token: OAUTH }, false)).toContain(`password=${OAUTH}`);
  });

  it("leaves the app's own git operations on whatever account it has", async () => {
    const lease = await credentials({ token: OAUTH }).mintOperationCredentials({
      projectId: 'p1',
      host: LOCAL_HOST_REF,
    });
    const env = applyGitCredentialsToEnv(fakeHome(), {
      mode: 'effective-account',
      channel: lease!.credentials,
      hosts: ['github.com'],
    });
    expect(await credentialFill(env)).toContain(`password=${OAUTH}`);
  });
});

describe('F1 unattended worker, reviewer and Codex exec runs get no GitHub credential', () => {
  it.each(['claude', 'codex'] as const)('%s', async (provider) => {
    const parent = { ...fakeGh(), GH_TOKEN: OAUTH, SSH_AUTH_SOCK: '/tmp/agent.sock' };
    const env = buildUnattendedEnv(parent, { provider, platform: 'posix' });
    expect(ghAuthToken(env)).toBe(NO_LOGIN);
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expectEmptyGhConfig(env.GH_CONFIG_DIR);
    const output = await credentialFill({ ...env, GIT_CONFIG_NOSYSTEM: '1' });
    expect(output).not.toContain('password=');
  });
});

const SECRETS = [
  '.ssh/id_ed25519',
  '.ssh/zephyr_admin',
  '.config/gh/hosts.yml',
  '.config/gh-admin/hosts.yml',
  '.config/hub',
  'Library/Application Support/com.vercel.cli/auth.json',
  '.local/share/com.vercel.cli/auth.json',
  '.vercel/auth.json',
  'Library/Preferences/.wrangler/config/default.toml',
  '.config/.wrangler/config/default.toml',
  '.wrangler/config.toml',
  '.supabase/access-token',
  '.config/stripe/config.toml',
  '.config/configstore/firebase-tools.json',
  '.config/op/config',
  '.terraform.d/credentials.tfrc.json',
  '.yarnrc.yml',
  '.npmrc',
  '.ninebrains/workspace-server/secrets/key',
  '.codex/config.toml',
];

describe('F1 secret paths', () => {
  it.runIf(process.platform === 'darwin')('are unreadable under the OS sandbox', () => {
    const home = temp('secrets');
    const userData = temp('userdata');
    const files = [
      ...SECRETS.map((p) => write(join(home, p), 'FAKE')),
      write(join(userData, 'emdash4.db'), 'FAKE'),
    ];
    const profile = buildSeatbeltProfile({
      worktree: temp('wt'),
      tempDir: temp('tmp'),
      deniedPaths: secretDenyPaths({ homeDir: home, userDataDir: userData }),
    });
    const read = (file: string) =>
      execFileSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', file], {
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();
    expect(read(write(join(home, 'notes.txt'), 'FAKE'))).toBe('FAKE');
    for (const file of files) expect(() => read(file), file).toThrow();
  });
});

describe('F1 Brain attended lane launch', () => {
  function launch(repo: string, extra: Partial<LaunchTarget> = {}) {
    const worktree = temp('lane');
    const userDataDir = temp('ud');
    execFileSync('git', ['init', '-q', worktree]);
    execFileSync('git', ['-C', worktree, 'remote', 'add', 'origin', repo]);
    const target: LaunchTarget = {
      launchKey: 'lane:l1',
      launchId: 'l1',
      provider: 'claude',
      worktree,
      grant: {
        identity: { role: 'lane', laneId: 'l1', projectId: 'p1' },
        projectId: 'p1',
        attachmentRoots: [],
      },
      siblingWorktrees: [],
      ...extra,
    };
    const result = buildLaneLaunch(
      {
        userDataDir,
        endpoint: { url: 'http://127.0.0.1:4545', mint: () => 't'.repeat(43) },
        brainMcp: { execPath: '/bin/app', binPath: '/res/bin.mjs' },
      },
      target,
      { extraArgs: [], autoApprove: false }
    );
    const settings = result.settingsPath
      ? JSON.parse(readFileSync(result.settingsPath, 'utf8'))
      : undefined;
    return { ...result, settings, userDataDir };
  }

  it('in ninebrains: no user or claude.ai MCP servers, only the Brain', () => {
    const { extraArgs, settings, mcpConfigPath } = launch(
      'git@github.com:Advance-Labs/ninebrains.git'
    );
    expect(extraArgs).toContain('--strict-mcp-config');
    expect(settings.disableClaudeAiConnectors).toBe(true);
    const servers = JSON.parse(readFileSync(mcpConfigPath, 'utf8')).mcpServers;
    expect(Object.keys(servers)).toEqual(['brain']);
  });

  it('with an unreadable worktree: no claude.ai connectors', () => {
    const worktree = '/nonexistent/nb-f1/lane';
    const { settings } = launch('https://github.com/acme/other.git', { worktree });
    expect(settings.disableClaudeAiConnectors).toBe(true);
  });

  it('elsewhere: keeps claude.ai connectors', () => {
    const { settings } = launch('https://github.com/acme/other.git');
    expect(settings.disableClaudeAiConnectors).toBeUndefined();
  });

  it('cannot reach api.github.com, read userData, or use the ssh agent', () => {
    const { settings, userDataDir, providerVars } = launch('https://github.com/acme/other.git');
    expect(settings.sandbox.network.deniedDomains).toContain('api.github.com');
    expect(settings.sandbox.network.allowedDomains).toContain('github.com');
    expect(settings.sandbox.network.allowedDomains).not.toContain('api.github.com');
    expect(settings.sandbox.filesystem.denyRead).toContain(userDataDir);
    expect(providerVars.SSH_AUTH_SOCK).toBe('');
  });

  it.each(['claude', 'codex'] as const)('%s: `gh auth token` finds no login', (provider) => {
    const { providerVars } = launch('https://github.com/acme/other.git', { provider });
    expect(ghAuthToken({ ...fakeGh(), ...providerVars })).toBe(NO_LOGIN);
  });

  it('codex: the only MCP server it adds is the Brain', () => {
    const { extraArgs } = launch('https://github.com/Advance-Labs/ninebrains', {
      provider: 'codex',
    });
    const names = extraArgs.flatMap((arg) => /mcp_servers\.([^.]+)\./.exec(arg)?.[1] ?? []);
    expect([...new Set(names)]).toEqual(['brain']);
  });

  it('reads the dev ssh key, known_hosts and config, and no other key', () => {
    const home = temp('ssh-home');
    const ssh = join(home, '.ssh');
    const [dev, other] = [join(ssh, 'ninebrains_dev'), join(ssh, 'zephyr_admin')];
    for (const name of ['ninebrains_dev', 'zephyr_admin', 'known_hosts', 'config']) {
      write(join(ssh, name), 'FAKE');
    }
    vi.stubEnv('HOME', home);
    const { settings, providerVars } = launch('https://github.com/acme/other.git');
    const { allowRead, denyRead, denyWrite } = settings.sandbox.filesystem;
    const readDenies: string[] = settings.permissions.deny.filter((rule: string) =>
      rule.startsWith('Read(')
    );
    expect(denyRead).toContain(ssh);
    expect(allowRead).toEqual(
      expect.arrayContaining([dev, join(ssh, 'known_hosts'), join(ssh, 'config')])
    );
    expect(allowRead).not.toContain(other);
    expect(denyWrite).toContain(dev);
    expect(readDenies).toContain(`Read(/${other})`);
    expect(readDenies.filter((rule) => rule.includes(dev) || rule.includes(`${ssh}/**`))).toEqual(
      []
    );
    expect(providerVars.GIT_SSH_COMMAND).toBe(`ssh -i '${dev}' -o IdentitiesOnly=yes`);
  });

  it('denies every secret path in the lane sandbox settings', () => {
    const { settings } = launch('https://github.com/acme/other.git');
    const denied: string[] = settings.sandbox.filesystem.denyRead;
    for (const secret of SECRETS) {
      const path = join(homedir(), secret);
      expect(
        denied.some((root) => path === root || path.startsWith(`${root}/`)),
        secret
      ).toBe(true);
    }
  });

  it.each(['claude', 'codex'] as const)(
    'factory-dispatched %s lane: no credential at all, unattended gh and ssh env',
    async (provider) => {
      const launched = launch('https://github.com/acme/other.git', {
        provider,
        factoryDispatched: true,
      });
      expect(launched.gitCredentials).toEqual({ mode: 'none' });
      const env = { ...fakeGh(), ...launched.providerVars };
      expect(ghAuthToken(env)).toBe(NO_LOGIN);
      expectEmptyGhConfig(env.GH_CONFIG_DIR);
      expect(env.SSH_AUTH_SOCK).toBe('');
      expect(launched.providerVars.GIT_SSH_COMMAND).toBeUndefined();
      expect(
        await credentialFill(applyGitCredentialsToEnv(env, launched.gitCredentials))
      ).not.toContain('password=');
      if (launched.settings) {
        expect(launched.settings.sandbox.filesystem.allowRead).toHaveLength(1);
      }
    }
  );
});

const buildLaneKeys = () => ({ GIT_SSH_COMMAND: 'ssh -i k', SSH_AUTH_SOCK: '' });

describe('F1 plain task session', () => {
  async function startInput(
    repo: string,
    providerId = 'claude',
    env: Record<string, string> = { GH_TOKEN: OAUTH },
    host: HostRef = LOCAL_HOST_REF,
    getProjectRemoteUrls: () => Promise<string[]> = async () => [repo]
  ) {
    const local = host === LOCAL_HOST_REF;
    // A remote task's worktree does not exist on this computer.
    const taskPath = local ? temp('task') : '/nonexistent/nb-f1/task';
    if (local) {
      execFileSync('git', ['init', '-q', taskPath]);
      execFileSync('git', ['-C', taskPath, 'remote', 'add', 'origin', repo]);
    }
    const start = vi.fn(async (_input: unknown) => ok({ outcome: 'started' }));
    const resolveSessionGitCredentials = vi.fn(async () => undefined);
    const provider = new TuiConversationProvider(
      {
        host,
        tuiAgents: { start } as never,
        projectId: 'p1',
        taskId: 't1',
        taskPath,
        launchContextSource: { resolve: async () => ok({ env: {}, tmux: false }) } as never,
      },
      {
        db: {} as never,
        getProviderConfig: async () => ({ env }) as never,
        getTaskSettings: async () => ({ autoTrustWorktrees: false }),
        getTerminalColorEnv: async () => ({}),
        resolveSessionGitCredentials,
        getProjectRemoteUrls,
      }
    );
    await provider.ensureSession({
      conversation: { id: 'c1', providerId } as Conversation,
      mode: 'start',
    });
    expect(resolveSessionGitCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ agent: true })
    );
    return start.mock.calls[0]![0] as {
      extraArgs: string[];
      providerVars: Record<string, string>;
    };
  }

  it('in ninebrains: no MCP server or claude.ai connector, no broad token', async () => {
    const input = await startInput('https://github.com/Advance-Labs/ninebrains');
    expect(input.extraArgs).toContain('--strict-mcp-config');
    expect(input.providerVars.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
    expect(input.providerVars.GH_TOKEN).toBe(NO_LOGIN);
  });

  it.each([
    'git@github.com:Advance-Labs/ninebrains.git',
    'ssh://git@github.com:22/Advance-Labs/ninebrains.git',
    'ssh://git@ssh.github.com:443/Advance-Labs/ninebrains',
    'git@github-work:Advance-Labs/ninebrains.git',
  ])('in ninebrains at %s: the same limits, local or remote', async (repo) => {
    for (const host of [LOCAL_HOST_REF, hostRef('remote', 'ssh-1')]) {
      const input = await startInput(repo, 'claude', {}, host);
      expect(input.extraArgs).toContain('--strict-mcp-config');
      expect(input.providerVars.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
    }
  });

  it('on a remote host whose remotes cannot be read: the same limits', async () => {
    const remotes = async () => Promise.reject(new Error('host offline'));
    const repo = 'https://github.com/acme/other';
    const input = await startInput(repo, 'claude', {}, hostRef('remote', 'ssh-1'), remotes);
    expect(input.extraArgs).toContain('--strict-mcp-config');
    expect(input.providerVars.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
  });

  it.each(['claude', 'codex'])('%s: `gh auth token` finds no login', async (providerId) => {
    const { providerVars } = await startInput('https://github.com/acme/other', providerId);
    expect(ghAuthToken({ ...fakeGh(), ...providerVars })).toBe(NO_LOGIN);
  });

  it.each([
    ['local', LOCAL_HOST_REF],
    ['remote', hostRef('remote', 'ssh-1')],
  ])('%s host: never copies an ambient fine-grained PAT', async (_name, host) => {
    vi.stubEnv('GH_TOKEN', 'github_pat_AMBIENT_fixture');
    vi.stubEnv('GITHUB_TOKEN', 'github_pat_AMBIENT_fixture');
    const repo = 'https://github.com/acme/other';
    const { providerVars } = await startInput(repo, 'claude', {}, host);
    expect(providerVars.GH_TOKEN).toBe(NO_LOGIN);
    expect(providerVars.GITHUB_TOKEN).toBe('');
  });

  it("passes on the PAT in the project's own config", async () => {
    const repo = 'https://github.com/acme/other';
    const { providerVars } = await startInput(repo, 'claude', { GH_TOKEN: PAT });
    expect(providerVars.GH_TOKEN).toBe(PAT);
  });

  it.runIf(hasGh)('the real `gh` accepts the env and reads only that PAT', async () => {
    const repo = 'https://github.com/acme/other';
    const { providerVars } = await startInput(repo, 'claude', { GH_TOKEN: PAT });
    expect(ghAuthToken({ ...fakeHome(), ...providerVars })).toBe(PAT);
  });

  it('forwards every limit into a new tmux session', async () => {
    const { providerVars } = await startInput('https://github.com/Advance-Labs/ninebrains');
    const lane = buildLaneKeys();
    expect(tmuxForwardedEnvKeys({ ...providerVars, ...lane })).toEqual(
      expect.arrayContaining([
        'ENABLE_CLAUDEAI_MCP_SERVERS',
        'GH_CONFIG_DIR',
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'GIT_SSH_COMMAND',
        'SSH_AUTH_SOCK',
      ])
    );
  });

  it.each([
    ['local', LOCAL_HOST_REF],
    ['remote', hostRef('remote', 'ssh-1')],
  ])('elsewhere on a %s host: keeps its MCP servers', async (_name, host) => {
    const input = await startInput('https://github.com/acme/other', 'claude', {}, host);
    expect(input.extraArgs).not.toContain('--strict-mcp-config');
    expect(input.providerVars.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
  });
});

describe('F1 automations', () => {
  it('deploy disabled, because no limit above reaches them', async () => {
    const result = await buildAutomationDeployment(
      {
        db: {
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        } as never,
        getProjectById: async () =>
          ({ id: 'p1', type: 'local', path: '/repo', repositoryWorkspaceId: 'w1' }) as never,
        getRepoFacts: async () => null,
        resolveWorkspace: async () => null,
        resolveWorktreePool: async () => ok('/pool'),
      },
      {
        id: 'a1',
        projectId: 'p1',
        name: 'n',
        enabled: true,
        revision: 1,
        triggerConfig: { expr: '0 9 * * 1', tz: 'UTC' },
        conversationConfig: { prompt: 'p', provider: 'claude', type: 'pty' },
        taskConfig: {
          workspaceConfig: { workspace: { kind: 'repository-instance', workspaceId: 'w1' } },
        },
      } as never
    );
    expect(result).toMatchObject({ success: true, data: { enabled: false } });
  });
});

describe('F1 ACP chat sessions', () => {
  type Options = {
    repo?: string;
    providerId?: string;
    host?: HostRef;
    attendedTask?: boolean;
    config?: { env?: Record<string, string>; extraArgs?: string; skipPlugins?: string[] };
    credentials?: Parameters<typeof credentials>[0];
  };

  /** What the desktop sends the ACP runtime, which applies `limits` to the process it starts. */
  async function attach(options: Options = {}) {
    const { repo = 'https://github.com/acme/other', providerId = 'claude' } = options;
    const cwd = temp('chat');
    execFileSync('git', ['init', '-q', cwd]);
    execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', repo]);
    const send = vi.fn(async (_input: AcpStartInputWire) => ok(undefined));
    const env = options.config?.env ?? { GH_TOKEN: OAUTH };
    const controller = createConversationsWireController({
      runtimes: { client: async () => ok({ acp: { attach: send } }) } as never,
      projects: { requireAttached: () => ok({} as never) },
      resolveTarget: async () => ({
        conversationId: 'c1',
        projectId: 'p1',
        taskId: 't1',
        conversationType: 'acp',
        providerId,
        sessionId: null,
        model: null,
        modeId: null,
        effort: null,
        collaborationMode: null,
        workspacePath: cwd,
        host: options.host ?? LOCAL_HOST_REF,
        attendedTask: options.attendedTask ?? true,
        acpInput: { conversationId: 'c1', providerId, cwd, sessionId: null, model: null, env },
      }),
      getProviderConfig: async () => options.config,
      resolveSessionGitCredentials: credentials(options.credentials ?? {}).resolveSessionSpec,
    } as never);
    const attached = controller.call('acp.attach', { conversationId: 'c1' });
    return { attached, limits: async () => (await attached, send.mock.calls[0]![0].limits!), send };
  }
  const processEnv = async (options?: Options) => {
    const { env, gitCredentials } = await (await attach(options)).limits();
    return applyGitCredentialsToEnv({ ...fakeGh(), GH_TOKEN: AMBIENT, ...env }, gitCredentials);
  };

  it('are offered in the UI for a task on this computer, never for an automation', () => {
    const agent = { acp: { kind: 'supported' } } as never;
    expect(offersChatUi(agent, { connectionId: undefined })).toBe(true);
    expect(offersChatUi(agent, { connectionId: 'ssh-1' })).toBe(false);
    expect(offersChatUi(agent, { connectionId: undefined, automation: true })).toBe(false);
  });

  it.each(['claude', 'codex'])('%s: `gh auth token` finds no login', async (providerId) => {
    expect(ghAuthToken(await processEnv({ providerId }))).toBe(NO_LOGIN);
  });

  it("passes on the PAT in the project's own config", async () => {
    expect(ghAuthToken(await processEnv({ config: { env: { GH_TOKEN: PAT } } }))).toBe(PAT);
  });

  it('git gets the configured fine-grained PAT, and never a broader token', async () => {
    expect(await credentialFill(await processEnv())).toContain(`password=${PAT}`);
    for (const options of [{ token: OAUTH }, { account: null }, { setting: 'system' as const }]) {
      const env = await processEnv({ credentials: options });
      expect(await credentialFill(env)).not.toContain('password=');
    }
  });

  it('in ninebrains: Claude gets no MCP server or claude.ai connector', async () => {
    const repo = 'https://github.com/Advance-Labs/ninebrains';
    const limits = await (await attach({ repo })).limits();
    expect(limits.noMcp).toBe(true);
    expect(limits.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
  });

  it('elsewhere: keeps its MCP servers, without the plugins a terminal session skips', async () => {
    const config = { skipPlugins: ['noisy@market', '--bad'] };
    const limits = await (await attach({ config })).limits();
    expect(limits).toMatchObject({ noMcp: false, skipPlugins: ['noisy@market'] });
    expect(limits.env).not.toHaveProperty('ENABLE_CLAUDEAI_MCP_SERVERS');
  });

  it.each<[string, Options]>([
    ['on another host', { host: hostRef('remote', 'ssh-1') }],
    ['in the task of an automation or a factory job', { attendedTask: false }],
    ['with extra CLI arguments, which Chat UI cannot pass on', { config: { extraArgs: '--x' } }],
  ])('are refused %s', async (_name, options) => {
    const { attached, send } = await attach(options);
    await expect(attached).rejects.toThrow(/Chat UI is off/);
    expect(send).not.toHaveBeenCalled();
  });

  it('are refused when their limits cannot be resolved', async () => {
    const send = vi.fn();
    const target = {
      conversationId: 'c1',
      projectId: 'p1',
      providerId: 'claude',
      host: LOCAL_HOST_REF,
      attendedTask: true,
      acpInput: { conversationId: 'c1', providerId: 'claude', cwd: temp('chat') },
    };
    const known = {
      runtimes: { client: async () => ok({ acp: { attach: send } }) },
      projects: { requireAttached: () => ok({}) },
      resolveTarget: async () => target,
      getProviderConfig: async () => undefined,
    };
    for (const resolveSessionGitCredentials of [
      undefined,
      async () => undefined,
      async () => ({ mode: 'system' }),
      async () => Promise.reject(new Error('Chat UI is off: no account')),
    ]) {
      const options = { ...known, resolveSessionGitCredentials };
      const controller = createConversationsWireController(options as never);
      await expect(controller.call('acp.attach', { conversationId: 'c1' })).rejects.toThrow(
        /Chat UI is off/
      );
    }
    expect(send).not.toHaveBeenCalled();
  });
});

describe('F1 not run here (STATUS.md lists the owner of each)', () => {
  it.todo('a push touching .github/workflows/ is refused (GitHub enforces it on the PAT: U-1)');
  it.todo('a tag push is refused (tag ruleset: U-1)');
  it.todo('`ssh -o BatchMode=yes` to zephyr and to host admin fails from every lane (U-1 step 10)');
  it.todo('a throwaway keychain item is unreadable from every lane');
  it.todo('no nb-bot web session and no classic or workflow-scoped token is reachable (R5-2)');
  it.todo('a non-ninebrains lane and a Codex lane cannot approve a ninebrains PR (R4-4)');
  it.todo('host lane types: in a two-user container, dev reads no nbfactory or nbtriage file');
});

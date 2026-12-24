/**
 * F1 (H-05, SEC-49), with FACTORY_ENABLED on: what each local lane type receives. Everything is a
 * fake: a temp HOME with a fake global git credential helper, fake ssh keys and CLI logins, a
 * fake account. `git` runs with no system config, so no real keychain is ever consulted.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyGitCredentialsToEnv } from '@emdash/core/primitives/git-credentials/api';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLaneLaunch, type LaunchTarget } from '@core/features/brain/node/launch-config';
import { TuiConversationProvider } from '@core/features/conversations/node/tui-conversation-provider';
import { buildUnattendedEnv } from '@core/features/exec-runs/api/node/run-env';
import { secretDenyPaths } from '@core/features/exec-runs/api/node/sandbox-settings';
import { buildSeatbeltProfile } from '@core/features/gates/node/capabilities/tests-sandbox';
import { createGitCredentialsService } from '@core/features/github/api/node/services/git-credentials-service';
import { GitCredentialServer } from '@core/features/github/node/services/git-credential-server';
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

const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `nb-f1-${name}-`)));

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
afterEach(() => servers.splice(0).forEach((server) => server.stop()));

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
async function sessionFill(options: Parameters<typeof credentials>[0]): Promise<string> {
  const spec = await credentials(options).resolveSessionSpec({
    projectId: 'p1',
    host: LOCAL_HOST_REF,
    agent: true,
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
    const parent = { ...fakeHome(), GH_TOKEN: OAUTH, SSH_AUTH_SOCK: '/tmp/agent.sock' };
    const env = buildUnattendedEnv(parent, { provider, platform: 'posix' });
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    // `gh` finds no login: its config dir is not a directory.
    expect(env.GH_CONFIG_DIR).toBe('/dev/null');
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
  function launch(repo: string) {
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
    const settings = JSON.parse(readFileSync(result.settingsPath!, 'utf8'));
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
});

describe('F1 plain task session', () => {
  async function startInput(repo: string) {
    const taskPath = temp('task');
    execFileSync('git', ['init', '-q', taskPath]);
    execFileSync('git', ['-C', taskPath, 'remote', 'add', 'origin', repo]);
    const start = vi.fn(async (_input: unknown) => ok({ outcome: 'started' }));
    const resolveSessionGitCredentials = vi.fn(async () => undefined);
    const provider = new TuiConversationProvider(
      {
        host: LOCAL_HOST_REF,
        tuiAgents: { start } as never,
        projectId: 'p1',
        taskId: 't1',
        taskPath,
        launchContextSource: { resolve: async () => ok({ env: {}, tmux: false }) } as never,
      },
      {
        db: {} as never,
        getProviderConfig: async () => ({ env: { GH_TOKEN: OAUTH } }) as never,
        getTaskSettings: async () => ({ autoTrustWorktrees: false }),
        getTerminalColorEnv: async () => ({}),
        resolveSessionGitCredentials,
      }
    );
    await provider.ensureSession({
      conversation: { id: 'c1', providerId: 'claude' } as Conversation,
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
    expect(input.providerVars.GH_TOKEN).toBe('');
  });

  it('elsewhere: keeps its MCP servers', async () => {
    const input = await startInput('https://github.com/acme/other');
    expect(input.extraArgs).not.toContain('--strict-mcp-config');
    expect(input.providerVars.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
  });
});

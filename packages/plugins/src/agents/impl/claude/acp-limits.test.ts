/** What the real Claude ACP adapter starts Claude Code with. `claude` itself is a script. */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provider } from './index';

let child: ChildProcess | undefined;
afterEach(() => void child?.kill('SIGKILL'));

/** Asks the adapter for a session and returns the first `claude` command line it ran. */
async function claudeArgs(
  limits: { noMcp: boolean; skipPlugins: string[] } | undefined,
  resume: boolean
): Promise<string[]> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nb-claude-acp-')));
  const seen = join(root, 'argv.json');
  const cli = join(root, 'claude');
  writeFileSync(
    cli,
    `#!${process.execPath}\nconst fs = require('fs');\n` +
      `if (process.argv.includes('--output-format')) {\n` +
      `  fs.writeFileSync(${JSON.stringify(`${seen}.tmp`)}, JSON.stringify(process.argv.slice(2)));\n` +
      `  fs.renameSync(${JSON.stringify(`${seen}.tmp`)}, ${JSON.stringify(seen)});\n}\n`
  );
  chmodSync(cli, 0o755);
  const acp = provider.behavior.acp!;
  const built = acp.buildSpawn({ cwd: root, env: {}, cli });
  child = spawn(built.command, built.args, {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      CLAUDE_CONFIG_DIR: join(root, 'config'),
      ...built.env,
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const agent = acp.connect({ stdin: child.stdin!, stdout: child.stdout! }, () => ({}) as never);
  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const request = { cwd: root, mcpServers: [], ...(limits ? acp.limitSession!(limits) : {}) };
  const sessionId = '6d1f3b0e-6b5e-4a53-9d5c-2f6f3a1c9b77';
  // The script answers nothing, so the session itself never opens.
  void (resume ? agent.loadSession!({ ...request, sessionId }) : agent.newSession(request)).catch(
    () => {}
  );
  return await vi.waitFor(() => JSON.parse(readFileSync(seen, 'utf8')) as string[], {
    timeout: 20_000,
    interval: 50,
  });
}

describe.skipIf(process.platform === 'win32')('Claude ACP session limits', () => {
  it.each([
    ['new', false],
    ['loaded', true],
  ])(
    'reach the command line of a %s session',
    async (_name, resume) => {
      const args = await claudeArgs({ noMcp: true, skipPlugins: ['noisy@market'] }, resume);
      expect(args.some((arg) => arg.startsWith('--resume'))).toBe(resume);
      expect(args).toContain('--strict-mcp-config');
      expect(args.join(' ')).not.toContain('--mcp-config ');
      expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toMatchObject({
        enabledPlugins: { 'noisy@market': false },
      });
    },
    30_000
  );

  it('are absent where nothing is limited', async () => {
    const args = await claudeArgs(undefined, false);
    expect(args).not.toContain('--strict-mcp-config');
  }, 30_000);
});

/**
 * The triage unit's side: one `claude` process per request, in its own process group and its own
 * temporary directory, both gone afterwards. It runs as uid `nbtriage`, which can read neither the
 * factory's state nor its secrets; the OS enforces that, not this file.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createController, type Controller } from '@emdash/wire/rpc';
import { MAX_TRIAGE_USD_PER_RUN } from '../../api/monitor';
import type { SecretStore } from '../../api/ports';
import { readTriageOutput, runPaths, triageArgv, triageEnv, triagePrompt } from './claude';
import { triageUnitContract, type TriageReply, type TriageRequest } from './contract';

/** Shorter than the client waits. */
export const TRIAGE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 1_000_000;

export interface TriageUnitOptions {
  secrets: SecretStore;
  /** Absolute path of the pinned CLI. */
  claudePath: string;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
}

const failed = (error: 'auth_expired' | 'failed', usd = 0): TriageReply => ({
  usd,
  outcome: { ok: false, error, retryAt: null },
});

export function createTriageUnit({
  secrets,
  claudePath,
  env = process.env,
  timeoutMs = TRIAGE_TIMEOUT_MS,
}: TriageUnitOptions): { controller: Controller; dispose(): void } {
  if (!isAbsolute(claudePath)) throw new Error('the claude path must be absolute');
  const running = new Set<ChildProcess>();

  async function run(request: TriageRequest): Promise<TriageReply> {
    // Read each time, so a new token needs no restart.
    const token = await secrets.get('claude-triage-token');
    if (!token.success) {
      process.stderr.write(`claude-triage-token: ${token.error}\n`);
      return failed('auth_expired');
    }
    const dir = await mkdtemp(join(tmpdir(), 'nb-triage-')); // mode 0700
    try {
      const paths = runPaths(dir);
      await mkdir(paths.configDir);
      await mkdir(paths.home);
      await writeFile(paths.mcpConfig, '{"mcpServers":{}}');
      const child = spawn(claudePath, triageArgv(paths), {
        cwd: paths.home,
        env: triageEnv(env, paths, token.data),
        shell: false,
        detached: true, // its own process group, so a kill reaches everything it started
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      running.add(child);
      try {
        return await collect(child, triagePrompt(request), timeoutMs);
      } finally {
        running.delete(child);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    controller: createController(triageUnitContract, { run }),
    dispose: () => running.forEach(kill),
  };
}

function collect(child: ChildProcess, prompt: string, timeoutMs: number): Promise<TriageReply> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => kill(child), timeoutMs);
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) kill(child);
      else chunks.push(chunk);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      process.stderr.write(`claude did not start: ${error.message}\n`);
      resolve(failed('failed'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      kill(child); // whatever it left behind in its group
      // Killed: it may have spent up to its own budget.
      if (code === null) resolve(failed('failed', MAX_TRIAGE_USD_PER_RUN));
      else resolve(readTriageOutput(Buffer.concat(chunks).toString('utf8'), code));
    });
    child.stdin!.on('error', () => {}); // it may exit before it reads its prompt
    child.stdin!.end(prompt);
  });
}

function kill({ pid }: ChildProcess): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

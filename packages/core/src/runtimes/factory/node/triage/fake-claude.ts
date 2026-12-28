/** A `claude` for the triage tests: it records how it was started and prints a scripted reply. */
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const INIT = { type: 'system', subtype: 'init', tools: [], mcp_servers: [] };

export const cliReply = (result: object, before: object[] = [INIT]): string =>
  JSON.stringify([
    ...before,
    { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.002, ...result },
  ]);

export interface CliCall {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
  /** What the config directory, cwd and MCP config held. */
  config: string[];
  files: string[];
  mcp: string;
}

export async function createFakeClaude(dir: string) {
  const path = join(dir, 'claude');
  const reply = join(dir, 'reply.json');
  const calls = join(dir, 'calls.jsonl');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
const mcp = argv.find((a) => a.startsWith('--mcp-config=')).slice('--mcp-config='.length);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({
  argv, env: process.env, cwd: process.cwd(), stdin: fs.readFileSync(0, 'utf8'),
  config: fs.readdirSync(process.env.CLAUDE_CONFIG_DIR), files: fs.readdirSync('.'),
  mcp: fs.readFileSync(mcp, 'utf8'),
}) + '\\n');
const { stdout, code, hang } = JSON.parse(fs.readFileSync(${JSON.stringify(reply)}, 'utf8'));
if (hang) setInterval(() => {}, 1000);
else { process.stdout.write(stdout); process.exitCode = code; }
`;
  await writeFile(path, script);
  await chmod(path, 0o700);
  const replyWith = (stdout: string, code = 0) =>
    writeFile(reply, JSON.stringify({ stdout, code }));
  return {
    path,
    replyWith,
    verdict: (verdict: object) =>
      replyWith(
        cliReply({
          result: JSON.stringify({ reason: 'r', draftText: null, job: null, ...verdict }),
        })
      ),
    hang: () => writeFile(reply, JSON.stringify({ hang: true })),
    async calls(): Promise<CliCall[]> {
      const text = await readFile(calls, 'utf8').catch(() => '');
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CliCall);
    },
  };
}

/**
 * The fake Claude CLI. It is a scripted stand-in that reports exactly the way Claude Code does:
 * it reads the hooks the runtime installed in `settings.json` and runs those commands with the
 * spawn's env and the event JSON on stdin.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeStdinHookCommand } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { vi } from 'vitest';

type HookSettings = { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };

export class FakeClaude {
  constructor(
    private readonly configDir: string,
    private readonly env: Record<string, string>
  ) {}

  /** UserPromptSubmit. */
  prompt(): Promise<void> {
    return this.installed('UserPromptSubmit', { prompt: 'go' });
  }

  stop(): Promise<void> {
    return this.installed('Stop', { stop_hook_active: false });
  }

  notification(notification_type: string, message: string): Promise<void> {
    return this.installed('Notification', { notification_type, message });
  }

  permissionPrompt(): Promise<void> {
    return this.notification('permission_prompt', 'Claude needs your permission to use Bash');
  }

  elicitationDialog(): Promise<void> {
    return this.notification('elicitation_dialog', 'Claude Code needs your input');
  }

  idlePrompt(): Promise<void> {
    return this.notification('idle_prompt', 'Claude is waiting for your input');
  }

  /** Claude Code's installed hooks carry no error event: this posts one the hook server accepts. */
  error(): Promise<void> {
    return this.run(makeStdinHookCommand('error'), {});
  }

  private async installed(hook: string, body: object): Promise<void> {
    const raw = await readFile(join(this.configDir, 'settings.json'), 'utf8');
    const command = (JSON.parse(raw) as HookSettings).hooks[hook]?.[0]?.hooks[0]?.command;
    if (!command) throw new Error(`The runtime installed no ${hook} hook`);
    await this.run(command, { hook_event_name: hook, ...body });
  }

  private async run(command: string, body: object): Promise<void> {
    // Two events in one fake millisecond would share a notification dedupe key.
    vi.setSystemTime(Date.now() + 1_000);
    await new Promise<void>((resolve, reject) => {
      const child = execFile('sh', ['-c', command], { env: this.env }, (error) =>
        error ? reject(error) : resolve()
      );
      child.stdin!.end(JSON.stringify(body));
    });
  }
}

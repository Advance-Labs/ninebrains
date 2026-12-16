import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { HookServerHandle } from './types';

const endpointSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.uuid(),
});

/**
 * Remembers the hook server's port and token, so agents that outlive this process in tmux can
 * still report to the next one. The token is a credential: never log it or a parse error that
 * could quote the file.
 */
export class HookEndpointStore {
  constructor(private readonly path: string) {}

  /** Null when there is nothing usable, including a file that other users could have read. */
  async load(): Promise<HookServerHandle | null> {
    try {
      if (process.platform !== 'win32' && ((await stat(this.path)).mode & 0o077) !== 0) return null;
      const parsed = endpointSchema.safeParse(JSON.parse(await readFile(this.path, 'utf8')));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async save(endpoint: HookServerHandle): Promise<void> {
    // A fresh file, then rename: `mode` does not apply to a file that already exists.
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(temporary, JSON.stringify(endpoint), { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

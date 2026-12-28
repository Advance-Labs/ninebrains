/**
 * The host's secret files (SEC-54, SEC-55): one file per secret in a directory that only the running
 * uid can use. Anything looser, or owned by another uid, is refused. Values are never logged.
 */
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import type { SecretName, SecretStore } from '../../api/ports';

export interface FileSecretStoreOptions {
  /** Absolute: the factory and the triage unit each pass their own. */
  dir: string;
  /** systemd's `$CREDENTIALS_DIRECTORY`, read first. systemd owns its permissions. */
  credentialsDirectory?: string;
  uid?: number;
}

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const trimNewline = (value: string) => value.replace(/\r?\n$/, '');

export function createFileSecretStore({
  dir,
  credentialsDirectory,
  uid = process.getuid?.(),
}: FileSecretStoreOptions): SecretStore {
  const mine = (stats: { uid: number; mode: number }, forbidden: number) =>
    stats.uid === uid && (stats.mode & forbidden) === 0;

  async function checkDir(): Promise<Result<void, 'missing' | 'unsafe_permissions'>> {
    if (!isAbsolute(dir)) return err('unsafe_permissions');
    try {
      const stats = await lstat(dir);
      return stats.isDirectory() && mine(stats, 0o077) ? ok() : err('unsafe_permissions');
    } catch (error) {
      return err(code(error) === 'ENOENT' ? 'missing' : 'unsafe_permissions');
    }
  }

  async function read(name: SecretName): ReturnType<SecretStore['get']> {
    const checked = await checkDir();
    if (!checked.success) return err(checked.error);
    let file;
    try {
      // Checked and read through one descriptor, so the file cannot be swapped in between.
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      file = await open(join(dir, name), flags);
      const stats = await file.stat();
      if (!stats.isFile() || !mine(stats, 0o177)) return err('unsafe_permissions');
      const value = trimNewline(await file.readFile('utf8'));
      return value ? ok(value) : err('missing');
    } catch (error) {
      return err(code(error) === 'ENOENT' ? 'missing' : 'unsafe_permissions');
    } finally {
      await file?.close();
    }
  }

  return {
    async get(name) {
      if (credentialsDirectory) {
        try {
          const file = await open(join(credentialsDirectory, name), 'r');
          try {
            const value = trimNewline(await file.readFile('utf8'));
            return value ? ok(value) : err('missing');
          } finally {
            await file.close();
          }
        } catch (error) {
          if (code(error) !== 'ENOENT') return err('unsafe_permissions');
        }
      }
      return read(name);
    },

    async set(name, value) {
      if (!isAbsolute(dir)) return err('unsafe_permissions');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await checkDir()).success) return err('unsafe_permissions');
      const temp = join(dir, `.${name}.${process.pid}.tmp`);
      await rm(temp, { force: true });
      await writeFile(temp, value, { mode: 0o600, flag: 'wx' });
      await chmod(temp, 0o600);
      await rename(temp, join(dir, name));
      return ok();
    },
  };
}

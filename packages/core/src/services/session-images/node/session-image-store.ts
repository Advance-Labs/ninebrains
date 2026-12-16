import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import {
  SESSION_IMAGE_MAX_BYTES,
  type SessionImageMimeType,
  type SessionImageUploadError,
  type SessionImageUploadResult,
} from '#primitives/session-control/api';

/** The parts of an uploaded file this store may use. Its name is left out on purpose. */
export type SessionImageFile = {
  readonly mimeType: string;
  bytes(): Promise<Uint8Array>;
};

const EXTENSIONS: Record<SessionImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * Images pasted into a terminal, one directory per session: `<root>/<session hash>/<uuid>.<ext>`.
 *
 * Nothing in a path comes from the client. The session key is hashed because it contains ids and
 * paths the client chose, the file name is random, and the extension follows the image's content.
 */
export class SessionImageStore {
  constructor(private readonly rootDirectory: string) {}

  async put(
    sessionKey: string,
    file: SessionImageFile
  ): Promise<Result<SessionImageUploadResult, SessionImageUploadError>> {
    // A transfer that fails or is too large rejects here, as the wire's own error.
    const data = await file.bytes();
    const mimeType = detectImageType(data);
    if (!mimeType || mimeType !== file.mimeType || data.byteLength > SESSION_IMAGE_MAX_BYTES) {
      return err({
        type: 'upload-rejected',
        message: 'The file is not an image of the declared type',
      });
    }

    const directory = this.directoryFor(sessionKey);
    const path = join(directory, `${randomUUID()}.${EXTENSIONS[mimeType]}`);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path, data, { mode: 0o600, flag: 'wx' });
      return ok({ path });
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined);
      return err({ type: 'io', message: `Could not store the image: ${String(error)}` });
    }
  }

  async remove(sessionKey: string): Promise<void> {
    await rm(this.directoryFor(sessionKey), { recursive: true, force: true });
  }

  /**
   * Removes the images of every session that `liveSessionKeys` does not list. It is called after
   * the directories are listed, so a session that starts meanwhile keeps its images.
   */
  async retain(liveSessionKeys: () => Iterable<string>): Promise<void> {
    const names = await readdir(this.rootDirectory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const kept = new Set([...liveSessionKeys()].map(directoryName));
    for (const name of names) {
      // Only what this store created, in case the directory is ever pointed somewhere else.
      if (!/^[a-f0-9]{64}$/u.test(name) || kept.has(name)) continue;
      await rm(join(this.rootDirectory, name), { recursive: true, force: true });
    }
  }

  private directoryFor(sessionKey: string): string {
    return join(this.rootDirectory, directoryName(sessionKey));
  }
}

function directoryName(sessionKey: string): string {
  return createHash('sha256').update(sessionKey).digest('hex');
}

function detectImageType(data: Uint8Array): SessionImageMimeType | null {
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...data.subarray(start, Math.min(end, data.length)));
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

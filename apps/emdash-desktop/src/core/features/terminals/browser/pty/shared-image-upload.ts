import {
  SESSION_IMAGE_MAX_BYTES,
  SESSION_IMAGE_MIME_TYPES,
} from '@emdash/core/primitives/session-control/api';
import { toast } from '@emdash/ui/react/primitives';
import type { SessionControl } from '@core/features/terminals/api/browser/pty/session-control';
import { isHeicLikeFile } from '@core/features/terminals/api/browser/pty/terminal-image-paths';
import { log } from '@core/primitives/logging/browser/logger';

const ACCEPTED_TYPES: readonly string[] = SESSION_IMAGE_MIME_TYPES;

/**
 * Copies images to the terminal's host and returns their paths there. Returns null after telling
 * the user, so the caller inserts nothing rather than some of the paths.
 */
export async function uploadSharedImages(
  control: Pick<SessionControl, 'uploadImage'>,
  files: File[]
): Promise<string[] | null> {
  try {
    const paths: string[] = [];
    for (const file of files) {
      const image = await toAcceptedImage(file);
      if (image.size > SESSION_IMAGE_MAX_BYTES) throw new Error('Images can be at most 25 MB.');
      const result = await control.uploadImage({
        name: 'image',
        mimeType: image.type,
        size: image.size,
        source: image.stream(),
      });
      if (!result.success) throw new Error(result.error.message ?? 'The upload failed.');
      paths.push(result.data.path);
    }
    return paths;
  } catch (error) {
    reportImageFailure(error);
    return null;
  }
}

/** The image on the system clipboard, or null when there is none. Throws if it is unreadable. */
export async function readClipboardImage(): Promise<File | null> {
  for (const item of await navigator.clipboard.read()) {
    const type =
      item.types.find((candidate) => ACCEPTED_TYPES.includes(candidate)) ??
      item.types.find((candidate) => candidate.startsWith('image/'));
    if (type) return new File([await item.getType(type)], 'image', { type });
  }
  return null;
}

export function reportImageFailure(error: unknown): void {
  log.warn('Terminal image upload failed', { error });
  toast.error('Could not add the image', {
    description: error instanceof Error ? error.message : undefined,
  });
}

/** Re-encodes formats the host does not accept, such as BMP, as PNG. */
async function toAcceptedImage(file: File): Promise<Blob> {
  if (ACCEPTED_TYPES.includes(file.type.toLowerCase())) return file;
  if (!isHeicLikeFile(file)) {
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
      bitmap.close();
      return await canvas.convertToBlob({ type: 'image/png' });
    } catch (error) {
      log.warn('Terminal image conversion failed', { type: file.type, error });
    }
  }
  throw new Error('Use a PNG, JPEG, GIF or WebP image.');
}

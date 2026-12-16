import { z } from 'zod';

/** Image types a terminal upload accepts. HEIC is converted on the desktop before uploading. */
export const SESSION_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export type SessionImageMimeType = (typeof SESSION_IMAGE_MIME_TYPES)[number];

export const SESSION_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

export const sessionImageUploadResultSchema = z.object({
  /** Absolute path on the host. The host chooses it; the client's file name is never used. */
  path: z.string().min(1),
});

export type SessionImageUploadResult = z.infer<typeof sessionImageUploadResultSchema>;

export const sessionImageUploadErrorSchema = z.discriminatedUnion('type', [
  /** The addressed session is not running. */
  z.object({ type: z.literal('not-found'), message: z.string().min(1) }),
  /** This runtime has nowhere to store uploads, as in the desktop's own local workers. */
  z.object({ type: z.literal('upload-unavailable'), message: z.string().min(1) }),
  /** The bytes are not an accepted image. */
  z.object({ type: z.literal('upload-rejected'), message: z.string().min(1) }),
  z.object({ type: z.literal('io'), message: z.string().min(1) }),
]);

export type SessionImageUploadError = z.infer<typeof sessionImageUploadErrorSchema>;

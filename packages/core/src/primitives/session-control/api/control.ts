import { z } from 'zod';

/** One connected device. An identity for convenience between one person's devices, not a credential. */
export const sessionViewerSchema = z.object({
  /** The desktop's persistent client id. */
  viewerId: z.string().min(1).max(128),
  /** Shown to the other viewers, for example "MacBook Pro". */
  label: z.string().min(1).max(64),
});

export type SessionViewer = z.infer<typeof sessionViewerSchema>;

/** The viewer that owns a session's size and keyboard. */
export const sessionControllerSchema = sessionViewerSchema.extend({
  /** Host clock, Unix ms, when this viewer took control. */
  since: z.number().int(),
});

export type SessionController = z.infer<typeof sessionControllerSchema>;

/** Makes `viewer` the controller. A viewer that already holds control keeps its record. */
export function claimControl(
  controller: SessionController | null,
  viewer: SessionViewer,
  now: number
): SessionController {
  if (controller?.viewerId === viewer.viewerId) return controller;
  return { viewerId: viewer.viewerId, label: viewer.label, since: now };
}

/**
 * Decides whether a resize request applies, and who controls the session afterwards.
 * Null means: ignore the request and report success.
 */
export function decideResize(
  controller: SessionController | null,
  viewer: SessionViewer | undefined,
  now: number
): { controller: SessionController | null } | null {
  if (!controller) return { controller: viewer ? claimControl(null, viewer, now) : null };
  return viewer?.viewerId === controller.viewerId ? { controller } : null;
}

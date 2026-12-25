import type { AppNotification } from './schemas';

export type NotificationRoutingSettings = {
  enabled: boolean;
  sound: boolean;
  osNotifications: boolean;
  soundFocusMode: 'always' | 'unfocused';
};

export type RoutingContext = {
  appFocused: boolean;
  settings: NotificationRoutingSettings;
};

export type RoutingDecision = {
  system: boolean;
  sound: boolean;
};

export type RoutingPolicy = (
  notification: AppNotification,
  context: RoutingContext
) => RoutingDecision;

/** Ninebrains: Mission Control's blocker notification; its producer skips the task on screen. */
export const NEEDS_YOU_NOTIFICATION_KIND = 'mission-control.needs-you';

export const defaultRoutingPolicy: RoutingPolicy = (notification, context) => {
  if (!context.settings.enabled) return { system: false, sound: false };
  if (notification.kind === 'update-error' || notification.kind === 'update-available') {
    return { system: false, sound: false };
  }

  return {
    system:
      context.settings.osNotifications &&
      // Ninebrains: shown over the app too, unless its task is on screen.
      (!context.appFocused || notification.kind === NEEDS_YOU_NOTIFICATION_KIND),
    sound:
      notification.sound !== null &&
      context.settings.sound &&
      (context.settings.soundFocusMode === 'always' || !context.appFocused),
  };
};

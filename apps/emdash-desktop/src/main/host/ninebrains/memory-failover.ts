import { dialog, type BrowserWindow } from 'electron';
import type { MemoryProvider } from '@core/features/memory/api/claude-mem';
import {
  DEFAULT_MEMORY_SETTINGS,
  MEMORY_SETTINGS_KEY,
  type MemorySettings,
} from '@core/features/memory/contributions/settings';
import {
  createMemoryFailoverService,
  type FailoverEvent,
} from '@core/features/memory/node/failover-service';
import type { PublishNotification } from '@core/services/notifications/api/schemas';
import type { AppSettingsService } from '@core/services/settings/node/app-settings-service';

/**
 * Hosts the claude-mem failover watcher in main.
 *
 * The policy and the file handling are portable and tested in
 * `core/features/memory/`. What lives here is the part that genuinely needs
 * Electron and the app's services: the once-ever consent prompt, the
 * notification, and a cached view of app settings so the polling loop can stay
 * synchronous.
 */

const PROVIDER_LABELS: Record<MemoryProvider, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  openrouter: 'OpenRouter',
};

export interface MemoryFailoverHostDeps {
  appSettings: Pick<AppSettingsService, 'get' | 'update' | 'on' | 'off'>;
  notifications(): { publish(input: PublishNotification): unknown };
  logger: {
    info(message: string, meta?: unknown): void;
    warn(message: string, meta?: unknown): void;
  };
  /** Parent for the consent dialog. A missing window just means an app-modal dialog. */
  getMainWindow?(): BrowserWindow | null;
  /** Swapped in tests so no real dialog is shown. */
  askUser?(): Promise<boolean>;
}

/** Starts the watcher. Returns the unregister for the app scope. */
export async function startMemoryFailover(deps: MemoryFailoverHostDeps): Promise<() => void> {
  // `get` is async but the poll loop is not, so keep a snapshot and refresh it
  // on change. Consent is read from this snapshot, so revoking it in Settings
  // takes effect on the next poll rather than the next restart.
  let settings: MemorySettings = await readSettings(deps);

  const listener = (key: string): void => {
    if (key !== MEMORY_SETTINGS_KEY) return;
    void readSettings(deps).then((next) => {
      settings = next;
    });
  };
  deps.appSettings.on('app-settings:changed', listener);

  let asking = false;

  const service = createMemoryFailoverService({
    consent: () => settings.manageProvider,
    preferred: () => settings.preferredProvider,
    rememberPreferred: (provider) => {
      settings = { ...settings, preferredProvider: provider };
      void deps.appSettings
        .update(MEMORY_SETTINGS_KEY, settings)
        .catch((error: unknown) =>
          deps.logger.warn('memory: could not store the home provider', { error })
        );
    },
    requestConsent: () => {
      if (asking) return;
      asking = true;
      void (async () => {
        try {
          const allowed = await (deps.askUser ?? (() => askViaDialog(deps)))();
          settings = {
            ...settings,
            manageProvider: allowed ? 'allowed' : 'denied',
          };
          await deps.appSettings.update(MEMORY_SETTINGS_KEY, settings);
          deps.logger.info('memory: claude-mem provider management', {
            manageProvider: settings.manageProvider,
          });
        } catch (error) {
          deps.logger.warn('memory: consent prompt failed', { error });
        } finally {
          asking = false;
        }
      })();
    },
    notify: (event) => publish(deps, event),
    onError: (context, error) => deps.logger.warn(context, { error }),
  });

  service.start();
  return () => {
    service.stop();
    deps.appSettings.off('app-settings:changed', listener);
  };
}

async function readSettings(deps: MemoryFailoverHostDeps): Promise<MemorySettings> {
  try {
    return (await deps.appSettings.get(MEMORY_SETTINGS_KEY)) ?? DEFAULT_MEMORY_SETTINGS;
  } catch {
    // An unreadable setting means "not allowed": never manage a file on a guess.
    return DEFAULT_MEMORY_SETTINGS;
  }
}

/**
 * The once-ever question. A native dialog rather than a renderer modal because
 * this runs at boot in main, may fire before a window is ready, and is asked at
 * most once for the life of the install.
 */
async function askViaDialog(deps: MemoryFailoverHostDeps): Promise<boolean> {
  const parent = deps.getMainWindow?.() ?? null;
  const options = {
    type: 'question' as const,
    buttons: ['Allow', 'Not now'],
    defaultId: 0,
    cancelId: 1,
    title: 'Keep claude-mem recording?',
    message: 'Let Ninebrains switch claude-mem to a backup provider?',
    detail:
      'claude-mem stops recording when its provider runs out of allowance. Ninebrains can ' +
      'switch it to another provider you have already configured (Gemini, then OpenRouter) ' +
      'and switch back once the first one resets.\n\n' +
      'This edits CLAUDE_MEM_PROVIDER in claude-mem’s own settings.json and changes nothing ' +
      'else. You can change this later in Settings.',
    noLink: true,
  };
  const result = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return result.response === 0;
}

function publish(deps: MemoryFailoverHostDeps, event: FailoverEvent): void {
  const to = PROVIDER_LABELS[event.to];
  const from = PROVIDER_LABELS[event.from];
  try {
    deps.notifications().publish({
      kind: 'memory.provider-switched',
      // One group, so a failover and its later return collapse together rather
      // than stacking up over a long session.
      groupKey: 'memory.provider-switched',
      title: event.returning ? `claude-mem is back on ${to}` : `claude-mem switched to ${to}`,
      body: event.returning
        ? `${from} covered the gap while ${to} was out of allowance.`
        : `${from} reported its allowance exhausted, so recording continues on ${to}.`,
      target: { kind: 'none' },
      source: { kind: 'app' },
      sound: null,
      dedupeKey: `memory.provider-switched:${event.from}:${event.to}`,
    });
  } catch (error) {
    deps.logger.warn('memory: could not publish the provider-switch notification', { error });
  }
}

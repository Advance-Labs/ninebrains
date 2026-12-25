import { createController, type Controller } from '@emdash/wire/rpc';
import { appSettingsContract, type AppSettings, type AppSettingsKey } from '../api';
import type { AppSettingsService } from './app-settings-service';

export type SettingsRuntimePort = {
  setKeyboardSettings(settings: AppSettings['keyboard']): void;
  setBrowserSettings(settings: AppSettings['browser']): void;
  setTheme(theme: AppSettings['theme']): void;
  setTrayVisible(visible: boolean): void;
};

async function reconcileSettingsRuntimeState(
  service: AppSettingsService,
  runtime: SettingsRuntimePort,
  key: AppSettingsKey
): Promise<void> {
  if (key === 'theme') {
    runtime.setTheme(await service.get('theme'));
  }
  if (key === 'keyboard') {
    runtime.setKeyboardSettings(await service.get('keyboard'));
  }
  if (key === 'browser') {
    runtime.setBrowserSettings(await service.get('browser'));
  }
  if (key === 'interface') {
    runtime.setTrayVisible((await service.get('interface')).showTrayIcon);
  }
}

/** Ninebrains: main writes these itself. A renderer write would skip the presence check (R5-4). */
const MAIN_OWNED: ReadonlySet<AppSettingsKey> = new Set(['ninebrains.factoryState']);

function refuseMainOwned(key: AppSettingsKey): void {
  if (MAIN_OWNED.has(key)) throw new Error(`The setting "${key}" cannot be changed from the app.`);
}

async function updateSetting<K extends AppSettingsKey>(
  service: AppSettingsService,
  key: K,
  value: AppSettings[K]
): Promise<void> {
  await service.update(key, value);
}

async function resetSettingField<K extends AppSettingsKey>(
  service: AppSettingsService,
  key: K,
  field: string
): Promise<void> {
  await service.resetField(key, field as keyof AppSettings[K]);
}

export function createAppSettingsWireController(
  service: AppSettingsService,
  runtime: SettingsRuntimePort
): Controller {
  return createController(appSettingsContract, {
    get: ({ key }) => service.get(key),
    getAll: () => service.getAll(),
    getWithMeta: ({ key }) => service.getWithMeta(key),
    update: async ({ key, value }) => {
      refuseMainOwned(key);
      await updateSetting(service, key, value);
      await reconcileSettingsRuntimeState(service, runtime, key);
    },
    reset: async ({ key }) => {
      refuseMainOwned(key);
      await service.reset(key);
      await reconcileSettingsRuntimeState(service, runtime, key);
    },
    resetField: async ({ key, field }) => {
      refuseMainOwned(key);
      await resetSettingField(service, key, field);
      await reconcileSettingsRuntimeState(service, runtime, key);
    },
  });
}

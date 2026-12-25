import { join } from 'node:path';
import { app } from 'electron';
import { COPYRIGHT } from '@core/primitives/app-identity/api/app-identity';
import type { AppConfig } from '../../core/config';
import { markUserDataConfigured } from '../../core/config';

export function applyIdentity(config: AppConfig): void {
  // Ninebrains: software factory H-10. safeStorage names its Keychain item after the app, so a dev
  // build takes its own name and cannot decrypt what a release build stored.
  app.setName(config.isDev ? `${config.identity.productName} Dev` : config.identity.productName);
  app.setAboutPanelOptions({
    applicationName: config.identity.productName,
    copyright: COPYRIGHT,
  });
  // EMDASH_USER_DATA_DIR redirects the whole profile (DB, logs, mementos) to an
  // isolated directory — used by the boot-measurement harness and scratch profiles.
  const userDataPath =
    config.userDataDir ?? join(app.getPath('appData'), config.identity.userDataDirName);
  app.setPath('userData', userDataPath);
  markUserDataConfigured();
}

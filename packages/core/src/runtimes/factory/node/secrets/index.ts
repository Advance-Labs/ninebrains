/** Owner: P-01. The host secret store, the Sentinel token minter and the send-identity check. */
import { dirname, join } from 'node:path';
import type { SecretStore } from '../../api/ports';
import type { HostDeps } from '../../api/services';
import { createGitHubAppTokenMinter } from './github-app';
import { createFileSecretStore } from './store';

export * from './github-app';
export * from './send-identity';
export * from './store';

export const createSecrets = ({ config }: HostDeps): SecretStore =>
  createFileSecretStore({
    // Next to the state directory, not inside it: <root>/{state,secrets}.
    dir: join(dirname(config.stateDir), 'secrets'),
    credentialsDirectory: process.env['CREDENTIALS_DIRECTORY'],
  });

export const createTokenMinter = ({ clock, config }: HostDeps) =>
  createGitHubAppTokenMinter({
    secrets: createSecrets({ clock, config }),
    appId: config.sentinelAppId,
    now: () => clock.now(),
  });

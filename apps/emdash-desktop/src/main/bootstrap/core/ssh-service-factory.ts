import type { Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import { MachinesService } from '@core/features/machines/api/node/machines-service';
import type { SshServiceHandle } from '@core/manifests/node/ssh-service-handle';
import type { AppDb } from '@core/services/app-db/node/db';
import { resolveSshConfig } from '@core/services/ssh/node/config/resolve-ssh-config';
import { parseSshConfigFile } from '@core/services/ssh/node/config/sshConfigParser';
import { createProductionSshConnectConfigResolver } from '@core/services/ssh/node/connect/production-connect-config';
import { SshConnectionsModel } from '@core/services/ssh/node/connections-model';
import type { SshCredentialService } from '@core/services/ssh/node/credentials/ssh-credential-service';
import { AppDbHostKeyStore } from '@core/services/ssh/node/host-keys/host-key-store';
import { HostKeyTrust } from '@core/services/ssh/node/host-keys/host-key-trust';
import { JumpHostTrust } from '@core/services/ssh/node/host-keys/jump-host-trust';
import { SshConnectionManager } from '@core/services/ssh/node/lifecycle/ssh-connection-manager';
import { SshService, type SshServiceDeps } from '@core/services/ssh/node/ssh-service';

export interface CreateSshServiceDeps {
  scope: Scope;
  db: AppDb;
  credentials: SshCredentialService;
  logger: Logger;
  telemetry: SshServiceDeps['telemetry'];
  /** Directory for generated OpenSSH files, including trusted jump-host keys. */
  sshStateDir: string;
}

export function createSshService(deps: CreateSshServiceDeps): SshServiceHandle {
  const scope = deps.scope.child('ssh-service');
  const connections = scope.use(new SshConnectionsModel());
  const hostKeys = new AppDbHostKeyStore(deps.db);
  const jumpHosts = new JumpHostTrust({ stateDir: deps.sshStateDir, resolveSshConfig });
  const resolveConnectConfig = createProductionSshConnectConfigResolver(
    deps.credentials,
    jumpHosts
  );
  const manager = new SshConnectionManager({
    hostKeys: new HostKeyTrust(hostKeys),
    publishEvent: (event) => connections.publishEvent(event),
    log: deps.logger,
  });
  const ssh = new SshService({
    db: deps.db,
    manager,
    runtime: connections,
    resolveConnectConfig,
    parseSshConfigFile,
    resolveSshConfig,
    hostKeys,
    jumpHosts,
    telemetry: deps.telemetry,
    log: deps.logger,
  });
  const machines = new MachinesService({
    db: deps.db,
    credentials: deps.credentials,
    ssh,
    log: deps.logger,
  });

  scope.add(() => manager.disconnectAll());

  let disposePromise: Promise<void> | undefined;
  return {
    control: ssh.control,
    bindLifecycle: (lifecycle) => ssh.bindLifecycle(lifecycle),
    ssh,
    machines,
    manager,
    connections,
    dispose() {
      disposePromise ??= scope.dispose();
      return disposePromise;
    },
  };
}

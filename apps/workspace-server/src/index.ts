import { createShellEnvManager } from '@emdash/core/services/shell-env/node';
import { createScope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import { initProcessLogging } from '@emdash/shared/logger/node';
import { createWorkspaceWireController } from './api/controller';
import { run as authorizeDesktop } from './commands/authorize-desktop';
import { run as backup } from './commands/backup';
import { run as doctor } from './commands/doctor';
import { run as factory } from './commands/factory';
import { run as restore } from './commands/restore';
import { run as rollback } from './commands/rollback';
import { run as triage } from './commands/triage';
import { run as upgrade } from './commands/upgrade';
import {
  formatWorkspaceServerConfigError,
  loadWorkspaceServerConfig,
  type WorkspaceServerConfig,
} from './config';
import { printable } from './daemon/host-system';
import { daemonPaths } from './daemon/paths';
import { removePidFile, writePidFile } from './daemon/pid-file';
import {
  describeServiceState,
  installService,
  isServiceManaged,
  serviceStatus,
  startService,
  stopService,
  uninstallService,
} from './daemon/service';
import { startDaemon } from './daemon/start';
import { statusDaemon } from './daemon/status';
import { stopDaemon } from './daemon/stop';
import { createWorkspaceServerRuntimeHost } from './gateway/workspace-workers';
import { serveSocket } from './wire/serve-socket';
import { serveStdio } from './wire/serve-stdio';

// Ninebrains: software-factory commands, one file each so lanes never share this one.
const factoryCommands = {
  factory,
  triage,
  'authorize-desktop': authorizeDesktop,
  backup,
  restore,
  upgrade,
  rollback,
  doctor,
};

type Disposable = {
  dispose(): void | Promise<void>;
};

async function main(): Promise<void> {
  const logger = initProcessLogging({ name: 'workspace-server' });
  const config = loadWorkspaceServerConfig();
  if (!config.success) {
    throw new Error(formatWorkspaceServerConfigError(config.error));
  }

  switch (config.data.command) {
    case 'serve': {
      const active = await serve(config.data, logger);
      installSignalHandlers(active);
      break;
    }
    case 'start':
      await runStart(config.data);
      break;
    case 'stop':
      await runStop(config.data);
      break;
    case 'status':
      await runStatus(config.data);
      break;
    case 'service':
      await runService(config.data);
      break;
    // Ninebrains: everything else is in the command table.
    default: {
      const active = await factoryCommands[config.data.command](config.data);
      if (active) installSignalHandlers(active);
    }
  }
}

async function serve(config: WorkspaceServerConfig, logger: Logger): Promise<Disposable> {
  const scope = createScope({
    label: config.serve.kind === 'socket' ? 'workspace-server' : 'workspace-server-stdio',
  });
  try {
    const shellEnv = createShellEnvManager({ target: process.env, logger });
    void shellEnv.refresh().catch((error: unknown) => {
      logger.warn('[shell-env] Unexpected initial capture failure', { error });
    });
    const runtimeHost = await createWorkspaceServerRuntimeHost({
      scope,
      socketPath: config.serve.kind === 'socket' ? config.serve.path : undefined,
      shellEnv,
      logger,
    });
    const controller = createWorkspaceWireController({
      appVersion: config.appVersion,
      runtimes: runtimeHost.runtimes,
      hostDependencies: runtimeHost.hostDependencies,
    });

    if (config.serve.kind !== 'socket') {
      const dispose = serveStdio(controller);
      scope.add(dispose);
      process.stderr.write('workspace-server wire stdio listening\n');
      return { dispose: () => scope.dispose() };
    }

    const handle = await serveSocket(controller, { socketPath: config.serve.path });
    scope.add(() => handle.dispose());
    const paths = daemonPaths(handle.socketPath);
    try {
      await writePidFile(paths.pidPath);
    } catch (error) {
      await scope.dispose();
      throw error;
    }
    process.stderr.write(`workspace-server wire socket listening at ${handle.socketPath}\n`);
    return {
      async dispose() {
        await removePidFile(paths.pidPath);
        await scope.dispose();
      },
    };
  } catch (error) {
    await scope.dispose();
    throw error;
  }
}

async function runStart(config: WorkspaceServerConfig): Promise<void> {
  if (config.serve.kind !== 'socket') throw new Error('start only supports socket mode');
  const options = { socketPath: config.serve.path };
  if (await isServiceManaged(options)) {
    const service = await startService(options);
    if (!service.success) throw new Error(service.error.message);
    process.stdout.write(
      `workspace-server service ${service.data.status} at ${service.data.socketPath}\n`
    );
    return;
  }
  const result = await startDaemon({ socketPath: config.serve.path });
  if (!result.success) throw new Error(result.error.message);
  process.stdout.write(
    `workspace-server daemon ${result.data.status} at ${result.data.paths.socketPath}\n`
  );
}

async function runStop(config: WorkspaceServerConfig): Promise<void> {
  if (config.serve.kind !== 'socket') throw new Error('stop only supports socket mode');
  const options = { socketPath: config.serve.path };
  if (await isServiceManaged(options)) {
    const service = await stopService(options);
    if (!service.success) throw new Error(service.error.message);
    process.stdout.write(
      `workspace-server service ${service.data.status === 'stopped' ? 'stopped' : 'not running'} ` +
        `at ${service.data.socketPath}\n`
    );
    return;
  }
  const result = await stopDaemon({ socketPath: config.serve.path });
  if (!result.success) throw new Error(result.error.message);
  process.stdout.write(
    result.data.status === 'stopped'
      ? `workspace-server daemon stopped at ${result.data.paths.socketPath}\n`
      : `workspace-server daemon not running at ${result.data.paths.socketPath}\n`
  );
}

async function runStatus(config: WorkspaceServerConfig): Promise<void> {
  if (config.serve.kind !== 'socket') throw new Error('status only supports socket mode');
  const options = { socketPath: config.serve.path };
  const service = (await isServiceManaged(options))
    ? await describeServiceState(options)
    : undefined;
  // The exit code follows health alone: the desktop reads it, and only a healthy server is usable.
  const result = await statusDaemon(config.serve.path);
  const suffix = service === undefined ? '' : ` [${service}]`;
  if (!result.success) {
    process.stderr.write(
      `workspace-server daemon ${result.error.type} at ${result.error.paths.socketPath}: ${result.error.message}${suffix}\n`
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `workspace-server daemon running at ${result.data.paths.socketPath} ` +
      `(version ${result.data.health.version}, uptime ${result.data.health.uptimeMs}ms)${suffix}\n`
  );
}

async function runService(config: WorkspaceServerConfig): Promise<void> {
  if (config.serve.kind !== 'socket') throw new Error('service only supports socket mode');
  const options = { socketPath: config.serve.path, appVersion: config.appVersion };
  switch (config.serviceAction) {
    case 'install': {
      const result = await installService(options);
      if (!result.success) throw new Error(result.error.message);
      process.stdout.write(
        `workspace-server service ${result.data.change} at ${result.data.socketPath} ` +
          `(version ${result.data.health.version})\nunit: ${result.data.unitPath}\n`
      );
      if (result.data.lingerCommand !== undefined) {
        process.stderr.write(
          'The service will stop when you log out and will not start at boot until lingering is ' +
            `enabled. Run:\n  ${result.data.lingerCommand}\n`
        );
      }
      return;
    }
    case 'uninstall': {
      const result = await uninstallService(options);
      if (!result.success) throw new Error(result.error.message);
      process.stdout.write(`workspace-server service ${result.data.status}\n`);
      return;
    }
    case 'status': {
      const result = await serviceStatus(options);
      if (!result.success) throw new Error(result.error.message);
      const { health } = result.data;
      process.stdout.write(
        [
          `unit: ${result.data.installed ? result.data.unitPath : 'not installed'}`,
          `enabled: ${result.data.enabled}`,
          `active: ${result.data.active}`,
          `starts at boot: ${result.data.lingering ? 'yes' : 'no (lingering is off)'}`,
          `socket: ${result.data.socketPath}`,
          `health: ${health === undefined ? 'no answer' : `ok (version ${health.version})`}`,
          '',
        ].join('\n')
      );
      if (result.data.active !== 'active' || health === undefined) process.exitCode = 1;
      return;
    }
    case undefined:
      throw new Error('service requires an action');
  }
}

function installSignalHandlers(active: Disposable): void {
  let disposing = false;
  const disposeAndExit = (signal: NodeJS.Signals): void => {
    if (disposing) return;
    disposing = true;
    Promise.resolve(active.dispose()).finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGINT', disposeAndExit);
  process.once('SIGTERM', disposeAndExit);
}

void main().catch((error: unknown) => {
  // Ninebrains: `upgrade` and `rollback` run as root and can fail with what `dev` said.
  const message = printable(error instanceof Error ? error.message : String(error));
  process.stderr.write(`workspace-server failed: ${message}\n`);
  process.exit(1);
});

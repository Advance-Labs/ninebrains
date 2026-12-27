import { type Result } from '@emdash/shared';
import { formatConfigError, parseConfig, type ConfigError } from '@emdash/shared/config';
import { z } from 'zod';

const WORKSPACE_SERVER_ENV_PREFIX = 'EMDASH_WS_';
const DEFAULT_ENV_FILES = ['.env'];
const workspaceServerCommands = [
  'serve',
  'start',
  'stop',
  'status',
  'service',
  // Ninebrains: software factory; each loads `commands/<name>.ts`.
  'factory',
  'triage',
  'authorize-desktop',
  'backup',
  'restore',
  'upgrade',
  'rollback',
  'doctor',
] as const;
// Ninebrains: these read `serve`; every other command gets its argv untouched.
const serverCommands: readonly WorkspaceServerCommand[] = [
  'serve',
  'start',
  'stop',
  'status',
  'service',
];
const serviceActions = ['install', 'uninstall', 'status'] as const;

export type WorkspaceServerCommand = (typeof workspaceServerCommands)[number];

export type ServiceAction = (typeof serviceActions)[number];

const text = z.string().trim().min(1).optional();

// Ninebrains: software-factory keys, declared once so N, O, P and E-06 only read them.
const factoryShape = {
  /** `EMDASH_WS_FACTORY_ENABLED`; nothing of the factory runs without it. */
  factoryEnabled: z.enum(['true', 'false']).optional(),
  factoryStateDir: text,
  factorySocketPath: text,
  triageSocketPath: text,
  /** An existing append-only file the host made (`chattr +a`); the factory never creates it. */
  auditLogPath: text,
  gatewayListen: text,
  gatewayHost: text,
  rpId: text,
  mobileDistDir: text,
  backupTarget: text,
  pinnedServerVersion: text,
  pinnedServerSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  vapidSubject: text,
  deadManUrl: text,
  sentinelAppId: text,
};

type FactoryKeys = Omit<z.infer<z.ZodObject<typeof factoryShape>>, 'factoryEnabled'>;
export type FactoryConfig = FactoryKeys & { enabled?: boolean };

export type WorkspaceServerConfig = {
  command: WorkspaceServerCommand;
  /** Set only for the `service` command. */
  serviceAction?: ServiceAction;
  appVersion: string;
  serve: { kind: 'stdio' } | { kind: 'socket'; path: string | undefined };
  /** Ninebrains: set only when a factory key is. */
  factory?: FactoryConfig;
  /** Ninebrains: a factory command's own argv, set only when there is some; it parses it. */
  args?: string[];
};

export const workspaceServerRawConfigSchema = z
  .object({
    command: z.enum(workspaceServerCommands).default('serve'),
    serviceAction: z.enum(serviceActions).optional(),
    mode: z.enum(['stdio', 'socket']).optional(),
    socketPath: z.string().trim().min(1, 'Socket path cannot be empty').optional(),
    appVersion: z.string().trim().min(1, 'App version cannot be empty').default('0.0.0'),
    ...factoryShape,
  })
  .transform((config): WorkspaceServerConfig => {
    const mode = config.mode ?? (config.socketPath === undefined ? 'stdio' : 'socket');

    const factory = factoryConfig(config);

    return {
      command: config.command,
      ...(config.serviceAction === undefined ? {} : { serviceAction: config.serviceAction }),
      appVersion: config.appVersion,
      serve:
        mode === 'socket'
          ? ({
              kind: 'socket',
              path: config.socketPath,
            } satisfies WorkspaceServerConfig['serve'])
          : ({ kind: 'stdio' } satisfies WorkspaceServerConfig['serve']),
      ...(factory === undefined ? {} : { factory }),
    };
  });

function factoryConfig(config: Record<string, unknown>): FactoryConfig | undefined {
  const entries = Object.keys(factoryShape).flatMap((key) => {
    const value = config[key];
    if (value === undefined) return [];
    return [key === 'factoryEnabled' ? ['enabled', value === 'true'] : [key, value]];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

export type WorkspaceServerConfigError = ConfigError;

export function loadWorkspaceServerConfig(
  argv = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  envFiles: readonly string[] = DEFAULT_ENV_FILES
): Result<WorkspaceServerConfig, WorkspaceServerConfigError> {
  const command = parseCommand(argv);
  if (!command.success) return command;
  const ownArgv = !serverCommands.includes(command.data.command);

  const parsed = parseConfig({
    schema: workspaceServerRawConfigSchema,
    argv: ownArgv ? [] : command.data.argv,
    env,
    envFiles,
    envPrefix: WORKSPACE_SERVER_ENV_PREFIX,
    defaults: {
      command: command.data.command,
      serviceAction: command.data.serviceAction,
      mode: command.data.command === 'serve' ? undefined : 'socket',
      appVersion: nonEmpty(env['npm_package_version']),
    },
    args: {
      options: {
        stdio: {
          type: 'boolean',
          key: false,
          whenPresent: { mode: 'stdio' },
          group: 'serve',
        },
        socket: {
          type: 'string',
          key: 'socketPath',
          optionalValue: true,
          whenPresent: { mode: 'socket' },
          group: 'serve',
        },
        'socket-path': {
          type: 'string',
          key: 'socketPath',
          whenPresent: { mode: 'socket' },
          group: 'serve',
        },
      },
    },
  });

  if (!parsed.success) return parsed;
  if (parsed.data.command !== 'serve' && parsed.data.serve.kind !== 'socket') {
    return {
      success: false,
      error: {
        type: 'args',
        message: `${parsed.data.command} only supports socket mode`,
      },
    };
  }

  if (ownArgv && command.data.argv.length > 0) {
    return { success: true, data: { ...parsed.data, args: command.data.argv } };
  }
  return parsed;
}

export function formatWorkspaceServerConfigError(error: WorkspaceServerConfigError): string {
  return formatConfigError(error).replace('Invalid config', 'Invalid workspace-server config');
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}

function parseCommand(
  argv: string[]
): Result<
  { command: WorkspaceServerCommand; serviceAction?: ServiceAction; argv: string[] },
  WorkspaceServerConfigError
> {
  const [first, ...rest] = argv;
  if (first === undefined || first.startsWith('--')) {
    return { success: true, data: { command: 'serve', argv } };
  }
  if (first === 'service') {
    const [action, ...serviceArgv] = rest;
    if (action === undefined || !isServiceAction(action)) {
      return {
        success: false,
        error: {
          type: 'args',
          message: `service requires one of: ${serviceActions.join(', ')}`,
        },
      };
    }
    return {
      success: true,
      data: { command: 'service', serviceAction: action, argv: serviceArgv },
    };
  }
  if (isWorkspaceServerCommand(first)) {
    return { success: true, data: { command: first, argv: rest } };
  }
  return {
    success: false,
    error: {
      type: 'args',
      message: `Unknown command '${first}'`,
    },
  };
}

function isWorkspaceServerCommand(value: string): value is WorkspaceServerCommand {
  return (workspaceServerCommands as readonly string[]).includes(value);
}

function isServiceAction(value: string): value is ServiceAction {
  return (serviceActions as readonly string[]).includes(value);
}

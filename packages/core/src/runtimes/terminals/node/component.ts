import { defineWireComponent, requireContract } from '@emdash/wire/worker';
import { z } from 'zod';
import { createJsonFileKeyValueStore } from '#primitives/kv/node';
import { terminalsContract } from '#runtimes/terminals/api';
import { NodeExecutionContext } from '#services/exec/api';
import { createNodeTerminalShellResolver, NodePtySpawner } from '#services/pty/node';
import { SessionImageStore } from '#services/session-images/node';
import { idlePolicyConfigSchema } from '#services/session-lifecycle/api';
import { userShellEnvContract } from '#services/shell-env/api';
import { createTerminalsController } from './api/controller';
import { TerminalsRuntime } from './runtime/runtime';

export const terminalsComponentConfigSchema = z.object({
  lifecycle: z
    .object({
      terminal: idlePolicyConfigSchema.optional(),
      sweepIntervalMs: z.number().int().positive().optional(),
    })
    .optional(),
  /** Set only where several desktops share the host; see `SharedHostTerminalsConfig`. */
  shared: z
    .object({
      imagesDirectory: z.string().min(1),
      survivorsPath: z.string().min(1),
    })
    .optional(),
});

/** What a shared host adds: session control, image uploads and shells that survive restarts. */
export type SharedHostTerminalsConfig = NonNullable<
  z.infer<typeof terminalsComponentConfigSchema>['shared']
>;

export const terminalsComponent = defineWireComponent({
  id: 'terminals',
  contract: terminalsContract,
  requirements: {
    userEnv: requireContract(userShellEnvContract),
  },
  configSchema: terminalsComponentConfigSchema,
  create: ({ config, dependencies, instance, logger, scope }) => {
    const runtime = new TerminalsRuntime({
      spawner: new NodePtySpawner(),
      userEnv: () => dependencies.userEnv.get(),
      createExecutionContext: (env) => new NodeExecutionContext({ env }),
      scope,
      lifecycle: config.lifecycle,
      createShellResolver: (env) => createNodeTerminalShellResolver({ env }),
      logger,
      ...(config.shared && {
        sessionControl: true,
        images: new SessionImageStore(config.shared.imagesDirectory),
        survivors: createJsonFileKeyValueStore({ path: config.shared.survivorsPath }),
      }),
    });
    scope.add(() => runtime.dispose());
    void runtime.restore().catch((error: unknown) => {
      logger.warn('terminals: restoring shells failed', { error: String(error) });
    });

    return instance({
      scope,
      controller: createTerminalsController(runtime),
    });
  },
});

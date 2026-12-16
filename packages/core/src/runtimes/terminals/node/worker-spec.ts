import type {
  ProvidedWireComponentRequirements,
  WireComponentWorkerCreateOptions,
} from '@emdash/wire/worker';
import type { z } from 'zod';
import {
  terminalsComponent,
  type SharedHostTerminalsConfig,
  type terminalsComponentConfigSchema,
} from './component';

type TerminalsConfig = z.infer<typeof terminalsComponentConfigSchema>;
type TerminalsWorkerOptions = WireComponentWorkerCreateOptions<
  (typeof terminalsComponent)['requirements'],
  TerminalsConfig
>;

export type TerminalsWorkerSpecInput = {
  executable: string;
  env: NodeJS.ProcessEnv;
  userEnv: ProvidedWireComponentRequirements<
    (typeof terminalsComponent)['requirements']
  >['userEnv'];
  /**
   * Genuinely per-app policy. The desktop keeps terminals alive for the app's lifetime, and
   * the workspace server until somebody kills them or tears down their workspace.
   */
  lifecycle: NonNullable<TerminalsConfig['lifecycle']>;
  /** Only the workspace server passes this. Without it terminals behave as on one desktop. */
  shared?: SharedHostTerminalsConfig;
};

/** Spawn spec for the terminals runtime worker. */
export function terminalsWorkerSpec(
  input: TerminalsWorkerSpecInput
): readonly [typeof terminalsComponent, TerminalsWorkerOptions] {
  return [
    terminalsComponent,
    {
      name: 'terminals',
      executable: input.executable,
      env: input.env,
      dependencies: { userEnv: input.userEnv },
      config: { lifecycle: input.lifecycle, ...(input.shared && { shared: input.shared }) },
    },
  ];
}

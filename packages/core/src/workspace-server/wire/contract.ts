import { defineContract, fallible, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import { catalogContract } from '#runtimes/catalog/api';
import { hostRuntimesDefinitions } from '#services/runtime-broker/api';
import { portForwardsContract } from '../port-forwards/contract';
import {
  wireHealthSchema,
  wireInitializeInputSchema,
  wireInitializeResultSchema,
  wireProtocolIncompatibleSchema,
} from './schemas';

export const workspaceWireContract = defineContract({
  health: procedure({ input: z.void().optional(), output: wireHealthSchema }),
  initialize: fallible({
    input: wireInitializeInputSchema,
    data: wireInitializeResultSchema,
    error: wireProtocolIncompatibleSchema,
  }),
  ...hostRuntimesDefinitions,
  portForwards: portForwardsContract,
  // Server-only: deliberately not a host runtime, so local desktop workers never carry it.
  catalog: catalogContract,
});

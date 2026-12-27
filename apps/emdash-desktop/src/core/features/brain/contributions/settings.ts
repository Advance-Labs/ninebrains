/** Ninebrains: software-factory budgets and Pause record (contracts §4), in desktop app settings. */
import { z } from 'zod';
import { defineSettingsContribution } from '@core/primitives/settings/api';
import {
  factoryBudgetsSchema,
  factoryPauseSchema,
  type FactoryBudgets,
} from '../api/factory-budgets';

/** What main records itself. The settings wire refuses renderer writes to this key (R5-4). */
export const factoryStateSchema = z.object({
  pause: factoryPauseSchema,
  /** List-price dollars spent on `day` (YYYY-MM-DD in `BUDGET_TZ`). */
  spend: z.object({ day: z.string(), usd: z.number().min(0) }),
});
export type FactoryState = z.infer<typeof factoryStateSchema>;

export const DEFAULT_FACTORY_STATE: FactoryState = {
  pause: { paused: false, reason: null, at: null, source: null },
  spend: { day: '', usd: 0 },
};

export const factoryStateSettingsContribution = defineSettingsContribution<
  'ninebrains.factoryState',
  FactoryState
>({
  key: 'ninebrains.factoryState',
  schema: factoryStateSchema,
  defaults: DEFAULT_FACTORY_STATE,
});

export const factoryBudgetsSettingsContribution = defineSettingsContribution<
  'ninebrains.factoryBudgets',
  FactoryBudgets
>({
  key: 'ninebrains.factoryBudgets',
  schema: factoryBudgetsSchema,
  defaults: factoryBudgetsSchema.parse({}),
});

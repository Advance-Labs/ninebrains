import { z } from 'zod';
import { defineSettingsContribution } from '@core/primitives/settings/api';
import { memoryProviderSchema } from '../api/claude-mem';

export const MEMORY_SETTINGS_KEY = 'ninebrains.memory' as const;

export const memorySettingsSchema = z.object({
  /**
   * Whether Ninebrains may rewrite `CLAUDE_MEM_PROVIDER` in claude-mem's own
   * `settings.json` when a provider runs out of allowance.
   *
   * `unset` is the shipped default and means "we have not asked yet". Ninebrains
   * asks once, the first time it sees claude-mem installed, and never again:
   * editing a file another tool owns is not something to do silently, but it is
   * also not something to nag about. `denied` is remembered as firmly as
   * `allowed` — a no here is permanent until the user changes it in Settings.
   */
  manageProvider: z.enum(['unset', 'allowed', 'denied']),
  /**
   * The provider to come back to once its allowance resets. Captured from the
   * user's own `CLAUDE_MEM_PROVIDER` at the moment they say yes, so we restore
   * the choice they actually made rather than assuming Claude.
   */
  preferredProvider: memoryProviderSchema.nullable(),
});

export type MemorySettings = z.infer<typeof memorySettingsSchema>;

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  manageProvider: 'unset',
  preferredProvider: null,
};

export const memorySettingsContribution = defineSettingsContribution<
  typeof MEMORY_SETTINGS_KEY,
  MemorySettings
>({
  key: MEMORY_SETTINGS_KEY,
  schema: memorySettingsSchema,
  defaults: DEFAULT_MEMORY_SETTINGS,
});

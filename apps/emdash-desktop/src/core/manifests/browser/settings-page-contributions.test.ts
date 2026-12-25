import { describe, expect, it } from 'vitest';
import { settingsPageTabSchema } from '@core/features/settings/contributions/views';
import { FACTORY_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { settingsPageContributions } from './settings-page-contributions';

describe('settings page contribution manifest', () => {
  it('defines each internal settings tab once and in schema order', () => {
    const ids = settingsPageContributions.map(({ id }) => id);
    const internalTabs = settingsPageTabSchema.options.filter(
      // Ninebrains: Factory is registered only with its fork flag.
      (id) => id !== 'docs' && (FACTORY_ENABLED || id !== 'factory')
    );

    expect(ids).toEqual(internalTabs);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

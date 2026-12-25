import { describe, expect, it } from 'vitest';
import { escalationsBrowserContributions } from '@core/features/escalations/contributions/browser';
import { intakeBrowserContributions } from '@core/features/intake/contributions/browser';
import { landingBrowserContributions } from '@core/features/landing/contributions/browser';
import { missionControlBrowserContributions } from '@core/features/mission-control/contributions/browser';
import { MISSION_CONTROL_COMMAND_DEFS } from '@core/features/mission-control/contributions/commands';
import { MISSION_CONTROL_VIEW_DEFS } from '@core/features/mission-control/contributions/views';
import { matchedTabsForQuery } from '@core/features/settings/browser/search/settings-search';
import {
  BRAIN_UI_ENABLED,
  FACTORY_ENABLED,
  MISSION_CONTROL_ENABLED,
} from '@core/primitives/app-identity/api/fork-flags';
import { settingsPageContributions } from './settings-page-contributions';

describe('software factory ships dark', () => {
  it('has both flags off, and the Brain UI still hidden', () => {
    expect([MISSION_CONTROL_ENABLED, FACTORY_ENABLED, BRAIN_UI_ENABLED]).toEqual([
      false,
      false,
      false,
    ]);
    expect(!FACTORY_ENABLED || MISSION_CONTROL_ENABLED).toBe(true);
  });

  it('adds no view, modal, command or settings page', () => {
    for (const slice of [
      escalationsBrowserContributions,
      intakeBrowserContributions,
      landingBrowserContributions,
      missionControlBrowserContributions,
    ]) {
      expect(slice).toEqual({ views: [], modalDefs: [] });
    }
    expect(MISSION_CONTROL_COMMAND_DEFS).toEqual([]);
    expect(MISSION_CONTROL_VIEW_DEFS).toEqual([]);
    expect(settingsPageContributions.map((page) => page.id)).not.toContain('factory');
    expect(matchedTabsForQuery('factory')).toEqual([]);
  });
});

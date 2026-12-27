import { MISSION_CONTROL_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { missionControlViewRuntime } from '../browser/mission-control-view';

export const missionControlBrowserContributions = {
  views: MISSION_CONTROL_ENABLED ? [missionControlViewRuntime] : [],
  modalDefs: [],
} as const;

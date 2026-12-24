import { missionControlViewDef } from '@core/features/mission-control/contributions/views';
import type { NavigationHistoryStore } from '@core/primitives/navigation/browser/navigation-history-store';
import type { NavigationStore } from '@core/primitives/navigation/browser/navigation-store';
import type { ViewRef } from '@core/primitives/views/api';

const LANDED_KEY = 'ninebrains:mission-control-landed';

/** The first launch with Mission Control lands on it; later launches restore the last view. */
export function landOnFirstLaunch(
  navigation: Pick<NavigationStore, 'navigate'>,
  storage: Pick<Storage, 'getItem' | 'setItem'> = window.localStorage
): void {
  if (storage.getItem(LANDED_KEY)) return;
  storage.setItem(LANDED_KEY, '1');
  navigation.navigate(missionControlViewDef({}));
}

export function toggleMissionControl(
  navigation: Pick<NavigationStore, 'navigate' | 'currentViewId'>,
  history: Pick<NavigationHistoryStore, 'nearestBefore'>,
  home: ViewRef
): void {
  if (navigation.currentViewId !== missionControlViewDef.id) {
    navigation.navigate(missionControlViewDef({}));
    return;
  }
  const previous = history.nearestBefore((entry) => entry.ref.viewId !== missionControlViewDef.id);
  navigation.navigate(previous?.ref ?? home);
}

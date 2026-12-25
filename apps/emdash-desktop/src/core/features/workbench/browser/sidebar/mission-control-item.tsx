import { Badge } from '@emdash/ui/react/primitives';
import { LayoutDashboard } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useNeedsYouCount } from '@core/features/mission-control/contributions/needs-you-count';
import { missionControlViewDef } from '@core/features/mission-control/contributions/views';
import {
  isCurrentView,
  useNavigate,
  useWorkspaceSlots,
} from '@core/primitives/navigation/browser/navigation-hooks';
import { SidebarMenuButton } from './sidebar-primitives';

/** Ninebrains: always in the sidebar while the flag is on, with the Needs-you count (R5-16). */
export const MissionControlSidebarItem = observer(function MissionControlSidebarItem() {
  const { navigate } = useNavigate();
  const { currentView } = useWorkspaceSlots();
  const needsYou = useNeedsYouCount();
  return (
    <SidebarMenuButton
      isActive={isCurrentView(currentView, 'mission-control')}
      onClick={() => navigate(missionControlViewDef({}))}
      aria-label="Mission Control"
      className="w-full justify-between"
    >
      <span className="flex items-center gap-2">
        <LayoutDashboard className="h-5 w-5 sm:h-4 sm:w-4" />
        Mission Control
      </span>
      {needsYou > 0 && <Badge>{needsYou}</Badge>}
    </SidebarMenuButton>
  );
});

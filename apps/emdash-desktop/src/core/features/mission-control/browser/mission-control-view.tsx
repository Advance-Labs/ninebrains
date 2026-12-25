import { observer } from 'mobx-react-lite';
import { useState, type ReactNode } from 'react';
import { missionControlViewDef } from '@core/features/mission-control/contributions/views';
import { Titlebar } from '@core/features/workbench/contributions/browser/Titlebar';
import { useViewParams } from '@core/primitives/navigation/browser/navigation-hooks';
import { defineViewRuntime } from '@core/primitives/views/react';
import { MissionControlList } from './mission-control-list';
import { PeekDrawer } from './peek-drawer';
import { RowChips } from './row-chips';
import { useMissionRows } from './use-mission-rows';

function MissionControlViewWrapper({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

function MissionControlTitlebar() {
  return <Titlebar leftSlot={<span className="text-sm font-medium">Mission Control</span>} />;
}

const MissionControlMainPanel = observer(function MissionControlMainPanel() {
  const { rows, digest } = useMissionRows();
  // A notification can open a row by navigating here with its id.
  const [openId, setOpenId] = useState(useViewParams(missionControlViewDef)?.rowId);
  return (
    <div className="h-full overflow-y-auto">
      <MissionControlList
        rows={rows}
        digest={digest}
        onOpen={(row) => setOpenId(row.id)}
        renderChips={(row) => <RowChips row={row} />}
      />
      <PeekDrawer
        row={rows.find((row) => row.id === openId)}
        onClose={() => setOpenId(undefined)}
      />
    </div>
  );
});

export const missionControlViewRuntime = defineViewRuntime(missionControlViewDef, {
  slots: {
    wrap: MissionControlViewWrapper,
    titlebar: MissionControlTitlebar,
    main: MissionControlMainPanel,
  },
});

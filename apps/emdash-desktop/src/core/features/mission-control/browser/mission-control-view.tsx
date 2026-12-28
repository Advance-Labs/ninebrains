import { observer } from 'mobx-react-lite';
import { useState, type ReactNode } from 'react';
import { getBrainClient } from '@core/features/brain/api/browser/client';
import { missionControlViewDef } from '@core/features/mission-control/contributions/views';
import { Titlebar } from '@core/features/workbench/contributions/browser/Titlebar';
import { FACTORY_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { useViewParams } from '@core/primitives/navigation/browser/navigation-hooks';
import { defineViewRuntime } from '@core/primitives/views/react';
import { FactoryPauseBanner, FactoryPauseButton } from './factory-pause-banner';
import { MissionControlList } from './mission-control-list';
import { PeekDrawer } from './peek-drawer';
import { ProposalDrawer } from './proposal-drawer';
import { RowChips } from './row-chips';
import { StatsPopover } from './stats-popover';
import { useFactoryPause } from './use-factory-pause';
import { useMissionRows } from './use-mission-rows';

function MissionControlViewWrapper({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

function FactoryPauseAction() {
  const { paused, pause } = useFactoryPause();
  return <FactoryPauseButton paused={paused} onPause={pause} />;
}

function MissionControlTitlebar() {
  return (
    <Titlebar
      leftSlot={<span className="text-sm font-medium">Mission Control</span>}
      rightSlot={FACTORY_ENABLED && <FactoryPauseAction />}
    />
  );
}

async function loadFactoryStats() {
  const result = await (await getBrainClient()).factoryStats();
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

function FactoryPause() {
  const { reasons, resume } = useFactoryPause();
  return reasons ? <FactoryPauseBanner reasons={reasons} onResume={resume} /> : null;
}

const MissionControlMainPanel = observer(function MissionControlMainPanel() {
  const { rows, digest } = useMissionRows();
  // A notification can open a row by navigating here with its id.
  const [openId, setOpenId] = useState(useViewParams(missionControlViewDef)?.rowId);
  return (
    <div className="h-full overflow-y-auto">
      {FACTORY_ENABLED && <FactoryPause />}
      {FACTORY_ENABLED && (
        <div className="mx-auto flex w-full max-w-4xl justify-end px-4 pt-2">
          <StatsPopover load={loadFactoryStats} />
        </div>
      )}
      <MissionControlList
        rows={rows}
        digest={digest}
        onOpen={(item) => setOpenId(item.id)}
        renderChips={(row) => <RowChips row={row} />}
      />
      <PeekDrawer
        row={rows.find((row) => row.id === openId)}
        onClose={() => setOpenId(undefined)}
      />
      <ProposalDrawer
        line={digest.find((line) => line.kind === 'proposal' && line.id === openId)}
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

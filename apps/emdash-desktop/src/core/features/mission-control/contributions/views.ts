import { z } from 'zod';
import { MISSION_CONTROL_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { workbenchLayout } from '@core/primitives/layouts/api';
import { defineView } from '@core/primitives/views/api';

const missionControlViewParams = z.object({ rowId: z.string().optional() });

export const missionControlViewDef = defineView<
  'mission-control',
  typeof missionControlViewParams,
  typeof workbenchLayout,
  z.ZodNever,
  never
>({
  id: 'mission-control',
  params: missionControlViewParams,
  layout: workbenchLayout,
});

export const MISSION_CONTROL_VIEW_DEFS: readonly (typeof missionControlViewDef)[] =
  MISSION_CONTROL_ENABLED ? [missionControlViewDef] : [];

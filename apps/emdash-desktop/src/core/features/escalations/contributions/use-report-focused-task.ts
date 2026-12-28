import { useEffect } from 'react';
import { MISSION_CONTROL_ENABLED } from '@core/primitives/app-identity/api/fork-flags';
import { getEscalationsClient } from '../api/client';

/** Tells main which task is on screen. Does nothing while Mission Control is off. */
export function useReportFocusedTask(taskId: string | undefined): void {
  useEffect(() => {
    if (!MISSION_CONTROL_ENABLED) return;
    void getEscalationsClient()
      .then((client) => client.setFocusedTask({ taskId: taskId ?? null }))
      .catch(() => {});
  }, [taskId]);
}

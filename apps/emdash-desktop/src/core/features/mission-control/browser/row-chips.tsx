import { Badge, Button } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { TaskGitDiffStats } from '@core/features/tasks/contributions/browser/task-git-diff-stats';
import { openExternal } from '@core/primitives/desktop-host/browser/host-client';
import { getPrNumber, selectCurrentPr, type PullRequest } from '@core/services/pull-requests/api';
import type { MissionRow } from './rows';

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED']);

function ciOf(checks: PullRequest['checks']): 'red' | 'pending' | 'green' | null {
  if (checks.length === 0) return null;
  if (checks.some((check) => FAILED.has(check.conclusion ?? ''))) return 'red';
  return checks.some((check) => check.conclusion === null) ? 'pending' : 'green';
}

/** The task's diff size and its PR with CI state. */
export const RowChips = observer(function RowChips({ row }: { row: MissionRow }) {
  const task = row.taskId ? getTaskStore(row.projectId, row.taskId) : undefined;
  if (!task) return null;
  const pr = selectCurrentPr(getTaskPrAssociationStore(task).pullRequests);
  const ci = pr ? ciOf(pr.checks) : null;
  return (
    <>
      <TaskGitDiffStats task={task} />
      {pr && <Badge>#{getPrNumber(pr)}</Badge>}
      {ci && <Badge>CI {ci}</Badge>}
      {pr && row.group === 'ready_for_review' && pr.url.startsWith('https://') && (
        <Button size="xs" variant="secondary" onClick={() => void openExternal(pr.url)}>
          Open PR
        </Button>
      )}
    </>
  );
});

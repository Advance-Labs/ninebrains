import { Badge, Button } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { TaskGitDiffStats } from '@core/features/tasks/contributions/browser/task-git-diff-stats';
import { openExternal } from '@core/primitives/desktop-host/browser/host-client';
import { getPrNumber, selectCurrentPr } from '@core/services/pull-requests/api';
import { checksCi, type MissionRow } from './rows';

/** The task's diff size and its PR with CI state. */
export const RowChips = observer(function RowChips({ row }: { row: MissionRow }) {
  const task = row.taskId ? getTaskStore(row.projectId, row.taskId) : undefined;
  if (!task) return null;
  const pr = selectCurrentPr(getTaskPrAssociationStore(task).pullRequests);
  const ci = pr ? checksCi(pr.checks) : null;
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

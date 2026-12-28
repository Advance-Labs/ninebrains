import { Badge, Button } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { TaskGitDiffStats } from '@core/features/tasks/contributions/browser/task-git-diff-stats';
import { confirmOpenExternalLink } from '@core/features/workbench/api/browser/open-external-link';
import { getPrNumber, selectCurrentPr } from '@core/services/pull-requests/api';
import { checksCi, type MissionRow } from './rows';

/** The task's diff size and its PR with CI state. A PR not synced yet comes from the landing. */
export const RowChips = observer(function RowChips({ row }: { row: MissionRow }) {
  const task = row.taskId ? getTaskStore(row.projectId, row.taskId) : undefined;
  const synced = task && selectCurrentPr(getTaskPrAssociationStore(task).pullRequests);
  const pr = synced
    ? { number: getPrNumber(synced), url: synced.url, ci: checksCi(synced.checks) }
    : row.pr && { ...row.pr, ci: row.ci === 'none' ? null : row.ci };
  return (
    <>
      {task && <TaskGitDiffStats task={task} />}
      {pr && <Badge>#{pr.number}</Badge>}
      {pr?.ci && <Badge>CI {pr.ci}</Badge>}
      {pr && row.group === 'ready_for_review' && pr.url.startsWith('https://') && (
        <Button size="xs" variant="secondary" onClick={() => confirmOpenExternalLink(pr.url)}>
          Open PR
        </Button>
      )}
    </>
  );
});

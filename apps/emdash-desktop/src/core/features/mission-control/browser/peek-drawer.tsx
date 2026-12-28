import { Button, Sheet, toast } from '@emdash/ui/react/primitives';
import { remote, type RemoteModel } from '@emdash/wire/state';
import { observer } from 'mobx-react-lite';
import { conversationsContract } from '@core/features/conversations/api';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { EscalationActions } from './escalation-actions';
import { HostLink } from './host-link';
import { PermissionList } from './permission-list';
import type { MissionRow } from './rows';
import { UntrustedText } from './untrusted-text';

let sessionRemote: Promise<RemoteModel<typeof conversationsContract.acp.session>> | undefined;

const getSessionRemote = () =>
  (sessionRemote ??= getConversationsClient().then((client) =>
    remote(conversationsContract.acp.session, client.acp.session, { lingerMs: 15_000 })
  ));

function AcpPermissions({ conversationId }: { conversationId: string }) {
  const session = useRemoteModelState(
    conversationsContract.acp.session,
    getSessionRemote,
    { conversationId },
    'state'
  );
  return (
    <PermissionList
      conversationId={conversationId}
      permissions={session.value?.pendingPermissions ?? []}
    />
  );
}

const RowDetail = observer(function RowDetail({ row }: { row: MissionRow }) {
  const { navigate } = useNavigate();
  const manager = row.taskId ? conversationRegistry.get(row.taskId) : undefined;
  const conversationOf = (id: string) => manager?.conversations.get(id);
  // The row's own ACP session is live, so it can show a permission before the next signal does.
  const permissionIds = new Set(row.permissionConversationIds);
  if (row.conversationId && conversationOf(row.conversationId)?.data.type === 'acp') {
    permissionIds.add(row.conversationId);
  }
  const stalledIds = row.stalledConversationIds.filter((id) => conversationOf(id));

  const stop = async () => {
    try {
      await Promise.all(stalledIds.map(async (id) => manager?.killSession(id)));
    } catch (error) {
      toast.error('Session not stopped', {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <div className="flex flex-col gap-3 overflow-y-auto p-4">
      <UntrustedText text={row.activity} />
      {[...permissionIds].map((id) => (
        <AcpPermissions key={id} conversationId={id} />
      ))}
      {row.hostEscalations.map((e) => (
        <div key={e.id} className="flex flex-col gap-2" data-testid="host-escalation">
          <span className="text-sm font-medium text-foreground">{e.title}</span>
          {/* A tool call is shown and answered in its own session, above. */}
          {e.kind === 'question' && <p className="text-sm text-foreground-muted">{e.body}</p>}
          {e.kind === 'question' && e.untrustedText && <UntrustedText text={e.untrustedText} />}
          <HostLink url={e.subject.url} />
          {e.urgency === 'normal' && (
            <>
              <p className="text-xs text-foreground-muted">
                Also on your phone. Later stops its reminders; the request stays open.
              </p>
              <EscalationActions escalation={e} choiceIds={['later']} />
            </>
          )}
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        {row.taskId && (
          <Button
            size="sm"
            onClick={() => navigate(taskViewDef({ projectId: row.projectId, taskId: row.taskId! }))}
          >
            Open task
          </Button>
        )}
        {stalledIds.length > 0 && (
          <Button size="sm" variant="secondary" onClick={() => void stop()}>
            Stop
          </Button>
        )}
      </div>
    </div>
  );
});

export function PeekDrawer({ row, onClose }: { row: MissionRow | undefined; onClose: () => void }) {
  return (
    <Sheet.Root open={row !== undefined} onOpenChange={(open) => !open && onClose()}>
      <Sheet.Content>
        <Sheet.Header>
          <Sheet.Title>{row?.name}</Sheet.Title>
        </Sheet.Header>
        {row && <RowDetail row={row} />}
      </Sheet.Content>
    </Sheet.Root>
  );
}

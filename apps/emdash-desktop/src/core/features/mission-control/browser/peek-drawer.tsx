import { Button, Sheet, toast } from '@emdash/ui/react/primitives';
import { remote, type RemoteModel } from '@emdash/wire/state';
import { observer } from 'mobx-react-lite';
import { conversationsContract } from '@core/features/conversations/api';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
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
  const conversation = row.conversationId
    ? manager?.conversations.get(row.conversationId)
    : undefined;

  return (
    <div className="flex flex-col gap-3 overflow-y-auto p-4">
      <UntrustedText text={row.activity} />
      {conversation?.data.type === 'acp' && (
        <AcpPermissions conversationId={conversation.data.id} />
      )}
      <div className="flex flex-wrap gap-2">
        {row.taskId && (
          <Button
            size="sm"
            onClick={() => navigate(taskViewDef({ projectId: row.projectId, taskId: row.taskId! }))}
          >
            Open task
          </Button>
        )}
        {row.stall && conversation && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              void manager?.killSession(conversation.data.id).catch((error: unknown) =>
                toast.error('Session not stopped', {
                  description: error instanceof Error ? error.message : String(error),
                })
              )
            }
          >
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

import type { SessionState } from '@emdash/core/runtimes/acp/api/client';
import { Button, toast } from '@emdash/ui/react/primitives';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import { UntrustedText } from './untrusted-text';

async function answer(conversationId: string, requestId: string, optionId: string) {
  try {
    const client = await getConversationsClient();
    const result = await client.acp.resolvePermission({ conversationId, requestId, optionId });
    if (!result.success) toast.error('Permission not answered');
  } catch (error) {
    toast.error('Permission not answered', {
      description: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Pending ACP permissions, each with the tool call it would allow. */
export function PermissionList({
  conversationId,
  permissions,
}: {
  conversationId: string;
  permissions: SessionState['pendingPermissions'];
}) {
  return permissions.map((request) => (
    <div key={request.requestId} className="flex flex-col gap-2">
      <span className="text-sm font-medium text-foreground">Permission requested</span>
      <UntrustedText text={JSON.stringify(request.toolCall, null, 2)} />
      <div className="flex flex-wrap gap-2">
        {request.options.map((option) => (
          <Button
            key={option.optionId}
            size="sm"
            variant="secondary"
            onClick={() => void answer(conversationId, request.requestId, option.optionId)}
          >
            {option.name}
          </Button>
        ))}
      </div>
    </div>
  ));
}

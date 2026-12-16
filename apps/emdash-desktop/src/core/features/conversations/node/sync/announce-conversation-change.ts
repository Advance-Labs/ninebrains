import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { mapConversationRowToConversation } from '@core/features/conversations/api/node/utils';
import type { ConversationEvent } from '@core/primitives/conversations/api';
import type { ConversationRow } from '@core/services/app-db/node/schema';
import { conversationWireEvents } from '../event-host';

type Changes = Extract<ConversationEvent, { type: 'changed' }>['changes'];

const FIELDS = [
  'title',
  'sessionId',
  'model',
  'modeId',
  'effort',
  'collaborationMode',
  'lastInteractedAt',
] as const satisfies readonly (keyof Changes)[];

/** Tells open windows and the search index what a host's snapshot changed in a conversation. */
export function announceConversationChange(before: ConversationRow, after: ConversationRow): void {
  const previous = mapConversationRowToConversation(before);
  const conversation = mapConversationRowToConversation(after);
  if (!previous || !conversation) return;
  const changed = FIELDS.filter((field) => previous[field] !== conversation[field]);
  if (changed.length === 0) return;
  const { id: conversationId, projectId, taskId } = conversation;
  if (changed.includes('title')) {
    conversationEvents._emit(
      'conversation:renamed',
      conversationId,
      projectId,
      taskId,
      conversation.title
    );
  }
  const changes: Changes = Object.fromEntries(changed.map((field) => [field, conversation[field]]));
  conversationWireEvents.emit(undefined, {
    type: 'changed',
    conversationId,
    projectId,
    taskId,
    changes,
  });
}

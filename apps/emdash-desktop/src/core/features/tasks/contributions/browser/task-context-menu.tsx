import { ContextMenu, toast } from '@emdash/ui/react/primitives';
import { Archive, Copy, MessageSquare, Pencil, Pin, PinOff, RotateCcw, Trash2 } from 'lucide-react';
import React from 'react';
import { BoundShortcut } from '@core/primitives/keybindings/browser/shortcut';

interface TaskContextMenuProps {
  children: React.ReactNode;
  isPinned: boolean;
  canPin: boolean;
  isArchived: boolean;
  archiveDisabledReason?: string;
  /** Set while a shared host is offline: nothing about the task can be changed then. */
  editDisabledReason?: string;
  branchName?: string;
  onPin: () => void;
  onUnpin: () => void;
  onRename: () => void;
  onArchive: () => void;
  onRestore?: () => void;
  onReconnect?: () => void;
  onConvertAutomation?: () => void;
  onDelete: () => void;
}

export function TaskContextMenu({
  children,
  isPinned,
  canPin,
  isArchived,
  archiveDisabledReason: archiveOnlyReason,
  editDisabledReason,
  branchName,
  onPin,
  onUnpin,
  onRename,
  onArchive,
  onRestore,
  onReconnect,
  onConvertAutomation,
  onDelete,
}: TaskContextMenuProps) {
  const archiveDisabledReason = editDisabledReason ?? archiveOnlyReason;
  const archiveDisabledReasonId = React.useId();
  const editDisabledReasonId = React.useId();
  const edit = {
    disabled: !!editDisabledReason,
    'aria-describedby': editDisabledReason ? editDisabledReasonId : undefined,
  };
  const handleCopyBranchName = async () => {
    if (!branchName) return;

    try {
      await navigator.clipboard.writeText(branchName);
      toast('Branch name copied');
    } catch {
      toast.error('Copy failed', {
        description: 'The branch name could not be copied to the clipboard.',
      });
    }
  };

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger>{children}</ContextMenu.Trigger>
      <ContextMenu.Content>
        {editDisabledReason && (
          <p id={editDisabledReasonId} className="max-w-60 px-2 py-1 text-xs text-foreground-muted">
            {editDisabledReason}
          </p>
        )}
        {canPin &&
          (isPinned ? (
            <ContextMenu.Item {...edit} onClick={onUnpin}>
              <PinOff className="size-4" />
              Unpin task
              <BoundShortcut command="task.pin" className="ml-auto" />
            </ContextMenu.Item>
          ) : (
            <ContextMenu.Item {...edit} onClick={onPin}>
              <Pin className="size-4" />
              Pin task
              <BoundShortcut command="task.pin" className="ml-auto" />
            </ContextMenu.Item>
          ))}
        <ContextMenu.Item {...edit} onClick={onRename}>
          <Pencil className="size-4" />
          Rename
          <BoundShortcut command="task.rename" className="ml-auto" />
        </ContextMenu.Item>
        {onReconnect && (
          <ContextMenu.Item onClick={onReconnect}>
            <RotateCcw className="size-4" />
            Reconnect
          </ContextMenu.Item>
        )}
        {onConvertAutomation && (
          <ContextMenu.Item onClick={onConvertAutomation}>
            <MessageSquare className="size-4" />
            Convert to regular task
          </ContextMenu.Item>
        )}
        {!isArchived && (
          <ContextMenu.Item
            disabled={!!archiveDisabledReason}
            aria-describedby={archiveDisabledReason ? archiveDisabledReasonId : undefined}
            onClick={onArchive}
          >
            <Archive className="size-4" />
            Archive
            <BoundShortcut command="task.archive" className="ml-auto" />
          </ContextMenu.Item>
        )}
        {archiveDisabledReason && (
          <span id={archiveDisabledReasonId} className="sr-only">
            {archiveDisabledReason}
          </span>
        )}
        {isArchived && onRestore && (
          <ContextMenu.Item {...edit} onClick={onRestore}>
            <RotateCcw className="size-4" />
            Restore
          </ContextMenu.Item>
        )}
        {branchName && (
          <ContextMenu.Item onClick={() => void handleCopyBranchName()}>
            <Copy className="size-4" />
            Copy branch name
            <BoundShortcut command="task.copyBranchName" className="ml-auto" />
          </ContextMenu.Item>
        )}
        <ContextMenu.Separator />
        <ContextMenu.Item {...edit} variant="destructive" onClick={onDelete}>
          <Trash2 className="size-4" />
          Delete
          <BoundShortcut command="task.delete" className="ml-auto" />
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
}

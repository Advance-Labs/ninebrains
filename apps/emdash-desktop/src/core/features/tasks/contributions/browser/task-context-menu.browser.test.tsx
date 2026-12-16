import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskContextMenu } from './task-context-menu';

vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({ BoundShortcut: () => null }));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('TaskContextMenu', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function disabledItems(editDisabledReason?: string) {
    await act(async () => {
      root.render(
        <TaskContextMenu
          isPinned={false}
          canPin
          isArchived={false}
          branchName="feature/x"
          editDisabledReason={editDisabledReason}
          onPin={vi.fn()}
          onUnpin={vi.fn()}
          onRename={vi.fn()}
          onArchive={vi.fn()}
          onDelete={vi.fn()}
        >
          <span data-testid="row">Task</span>
        </TaskContextMenu>
      );
    });
    await act(async () => {
      host
        .querySelector('[data-testid=row]')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
    });
    const items = () => [...document.querySelectorAll('[role=menuitem]')];
    await vi.waitFor(() => expect(items()).toHaveLength(5));
    return items()
      .filter((item) => item.getAttribute('aria-disabled') === 'true')
      .map((item) => item.textContent?.trim());
  }

  it('offers every change while the host is connected', async () => {
    expect(await disabledItems()).toEqual([]);
  });

  it('explains why a task on an offline shared host cannot be changed', async () => {
    expect(await disabledItems('Zephyr is offline.')).toEqual([
      'Pin task',
      'Rename',
      'Archive',
      'Delete',
    ]);
    expect(document.querySelector('[role=menu]')?.textContent).toContain('Zephyr is offline.');
  });
});

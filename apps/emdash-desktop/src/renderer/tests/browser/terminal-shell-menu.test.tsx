import { Tooltip } from '@emdash/ui/react/primitives';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewTerminalButton } from '@core/features/terminals/browser/task-terminal/terminal-drawer-tab-bar';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

// The Brain TUI item ships behind BRAIN_UI_ENABLED (off in releases); these tests cover it on.
vi.mock('@core/primitives/app-identity/api/fork-flags', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  BRAIN_UI_ENABLED: true,
}));

describe('terminal shell menu', () => {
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

  it('shows a loading item while shell availability is unresolved', async () => {
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <NewTerminalButton
            shellMenuState={{ kind: 'loading' }}
            onShellMenuOpen={() => {}}
            onRetryShellAvailability={() => {}}
            onAddTerminal={() => {}}
            onOpenBrain={() => {}}
          />
        </Tooltip.Provider>
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="New terminal with shell"]')!.click();
    });

    expect(document.body.textContent).toContain('Loading shells');
  });

  it('offers a retry after an availability failure', async () => {
    const onRetry = vi.fn();
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <NewTerminalButton
            shellMenuState={{ kind: 'error', message: 'Remote endpoint unavailable' }}
            onShellMenuOpen={() => {}}
            onRetryShellAvailability={onRetry}
            onAddTerminal={() => {}}
            onOpenBrain={() => {}}
          />
        </Tooltip.Provider>
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="New terminal with shell"]')!.click();
    });
    const retry = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]')
    ).find((item) => item.textContent?.includes('Failed to load shells'));

    expect(retry?.title).toBe('Remote endpoint unavailable');
    await act(async () => retry!.click());
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('loads again whenever the shell menu is reopened', async () => {
    const onOpen = vi.fn();
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <NewTerminalButton
            shellMenuState={{
              kind: 'ready',
              availability: [
                {
                  id: 'bash',
                  label: 'Bash',
                  isSystemDefault: true,
                  available: true,
                },
              ],
            }}
            onShellMenuOpen={onOpen}
            onRetryShellAvailability={() => {}}
            onAddTerminal={() => {}}
            onOpenBrain={() => {}}
          />
        </Tooltip.Provider>
      );
    });
    const trigger = host.querySelector<HTMLButtonElement>(
      '[aria-label="New terminal with shell"]'
    )!;

    await act(async () => trigger.click());
    expect(document.body.textContent).toContain('Bash');
    await act(async () => trigger.click());
    await act(async () => trigger.click());

    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('offers the Brain TUI below the shells', async () => {
    const onOpenBrain = vi.fn();
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <NewTerminalButton
            shellMenuState={{ kind: 'ready', availability: [] }}
            onShellMenuOpen={() => {}}
            onRetryShellAvailability={() => {}}
            onAddTerminal={() => {}}
            onOpenBrain={onOpenBrain}
          />
        </Tooltip.Provider>
      );
    });
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="New terminal with shell"]')!.click()
    );
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('Brain TUI')
    );
    await act(async () => item!.click());
    expect(onOpenBrain).toHaveBeenCalledOnce();
  });
});

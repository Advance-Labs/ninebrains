import '@emdash/ui/style.css';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { factoryBudgetsSchema } from '@core/features/brain/api/factory-budgets';
import { FactorySettingsForm, type FactorySettingsFormProps } from './factory-settings-form';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('Settings → Factory', () => {
  let host: HTMLDivElement;
  let root: Root;
  const button = (name: string) =>
    [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(name))!;
  const field = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  const click = (name: string) => act(async () => button(name).click());
  const render = (over: Partial<FactorySettingsFormProps> = {}) =>
    act(async () =>
      root.render(
        <FactorySettingsForm
          intake={{ repos: [], githubMaintainers: {} }}
          budgets={factoryBudgetsSchema.parse({})}
          onSave={async () => null}
          onBudgets={() => {}}
          {...over}
        />
      )
    );

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows the notes and the monthly worst case, with Advanced collapsed', async () => {
    await render();
    expect(host.textContent).toContain('repo admin');
    expect(host.textContent).toContain('Linear issues arrive as proposals');
    expect(host.textContent).toContain('$775');
    expect(host.textContent).not.toContain('Jobs at once');
    expect(host.querySelector('[aria-label*="Linear"]')).toBeNull();

    await click('Advanced');
    expect(host.textContent).toContain('Jobs at once');
    expect(host.textContent).not.toMatch(/auto-?land/i);
  });

  it('saves a new repository through onSave, and refuses a bot maintainer', async () => {
    const onSave = vi.fn(async () => null);
    await render({ onSave });
    await click('Add repository');
    await act(() => userEvent.fill(field('Repository 1'), 'o/r'));
    await act(() => userEvent.fill(field('Maintainers for repository 1'), 'nb-bot'));
    await click('Save');
    expect(onSave).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Bot accounts cannot be maintainers');

    await act(() => userEvent.fill(field('Maintainers for repository 1'), 'ann'));
    await click('Save');
    expect(onSave).toHaveBeenCalledWith({ repos: ['o/r'], githubMaintainers: { 'o/r': ['ann'] } });
  });

  it('shows what main stored after a save, including prefilled admins', async () => {
    await render({
      onSave: async () => ({ repos: ['o/r'], githubMaintainers: { 'o/r': ['admin1'] } }),
    });
    await click('Add repository');
    await act(() => userEvent.fill(field('Repository 1'), 'o/r'));
    await click('Save');
    expect(field('Maintainers for repository 1').value).toBe('admin1');
  });
});

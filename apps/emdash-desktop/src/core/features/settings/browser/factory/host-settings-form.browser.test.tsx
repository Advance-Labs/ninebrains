import '@emdash/ui/style.css';
import { hostCapsSchema, type MonitorConfig } from '@emdash/core/runtimes/factory/api';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { HostSettingsForm, type HostSettingsFormProps } from './host-settings-form';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;
const field = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
const button = (name: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;
const click = (element: HTMLElement) => act(async () => element.click());

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const config: MonitorConfig = {
  github: { orgs: ['o'], user: 'ann', sendAllowed: false },
  linear: { teams: ['ADV'], sendAllowed: true },
  slack: { channels: [], dmsAndMentionsOnly: true, sendAllowed: true },
};
const caps = hostCapsSchema.parse({});
const render = (over: Partial<HostSettingsFormProps> = {}) =>
  act(async () =>
    root.render(
      <HostSettingsForm
        settings={{
          caps,
          monitor: { config, identities: { linear: 'mismatch', slack: 'bot' } },
        }}
        onSaveCaps={async () => true}
        onSaveMonitor={async () => true}
        {...over}
      />
    )
  );

it('shows the default quiet hours and saves all limits at once', async () => {
  const onSaveCaps = vi.fn(async () => true);
  await render({ onSaveCaps });
  expect([field('Quiet hours start').value, field('Quiet hours end').value]).toEqual([
    '21:45',
    '08:00',
  ]);
  expect(field('Pushes per day').value).toBe('5');
  expect(button('Save notifications').disabled).toBe(true);

  await act(() => userEvent.fill(field('Pushes per day'), ''));
  expect(button('Save notifications').disabled).toBe(true);
  await act(() => userEvent.fill(field('Pushes per day'), '2'));
  await act(() => userEvent.fill(field('Quiet hours start'), '22:00'));
  await click(field('Tell me when the digest is ready'));
  await click(button('Save notifications'));
  expect(onSaveCaps).toHaveBeenCalledWith({
    quietHours: { start: '22:00', end: '08:00' },
    maxPushesPerDay: 2,
    digestPushAtQuietEnd: true,
  });
  await vi.waitFor(() => expect(button('Save notifications').disabled).toBe(true));
});

it('keeps an edit that was not confirmed', async () => {
  await render({ onSaveCaps: async () => false });
  await click(field('Quiet hours'));
  expect(field('Quiet hours start')).toBeNull();
  await click(button('Save notifications'));
  expect(button('Save notifications').disabled).toBe(false);
  expect(field('Quiet hours start')).toBeNull();
});

it('shows each identity result, and turns a source off', async () => {
  const onSaveMonitor = vi.fn(async () => true);
  await render({ onSaveMonitor });
  expect(host.textContent).toContain('this token does not post as the bot');
  expect(host.textContent).toContain('Identity check passed');
  await click(field('Watch Slack'));
  await click(field('Allow sending to Linear'));
  await click(button('Save sources'));
  expect(onSaveMonitor).toHaveBeenCalledWith({
    ...config,
    linear: { teams: ['ADV'], sendAllowed: false },
    slack: null,
  });
});

it('offers no sources when the host cannot say what it watches', async () => {
  await render({ settings: { caps, monitor: null } });
  expect(host.textContent).toContain('Update it');
  expect(field('Watch GitHub')).toBeNull();
});

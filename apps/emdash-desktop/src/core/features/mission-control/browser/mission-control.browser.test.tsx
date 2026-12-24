import '@emdash/ui/style.css';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FactoryPauseBanner, FactoryPauseButton } from './factory-pause-banner';
import { MissionControlList } from './mission-control-list';
import { PermissionList } from './permission-list';
import type { MissionRow } from './rows';
import { UntrustedText } from './untrusted-text';

const resolvePermission = vi.hoisted(() => vi.fn(async () => ({ success: true })));

vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ acp: { resolvePermission } }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

const row = (id: string, over: Partial<MissionRow> = {}): MissionRow => ({
  id,
  projectId: 'p1',
  taskId: id,
  conversationId: 'c1',
  jobId: null,
  name: `Task ${id}`,
  activity: 'working',
  group: 'working',
  signal: 'live',
  since: Date.now(),
  tier: null,
  stall: null,
  ci: null,
  ...over,
});

describe('mission control', () => {
  let host: HTMLDivElement;
  let root: Root;
  const render = (node: React.ReactNode) => act(async () => root.render(node));
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(name));

  beforeEach(() => {
    resolvePermission.mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows one pause banner listing every tripped rule, with Resume', async () => {
    const onResume = vi.fn();
    await render(
      <FactoryPauseBanner reasons={['disk is low', '$30.00 spent']} onResume={onResume} />
    );
    expect(host.querySelectorAll('[data-testid="factory-pause-banner"]')).toHaveLength(1);
    expect([...host.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'disk is low',
      '$30.00 spent',
    ]);
    await act(async () => button('Resume')!.click());
    expect(onResume).toHaveBeenCalledOnce();
  });

  it('offers Pause only while the factory is known to be running', async () => {
    const onPause = vi.fn();
    await render(<FactoryPauseButton paused={undefined} onPause={onPause} />);
    expect(button('Pause factory')).toBeUndefined();
    await render(<FactoryPauseButton paused onPause={onPause} />);
    expect(button('Pause factory')).toBeUndefined();
    await render(<FactoryPauseButton paused={false} onPause={onPause} />);
    await act(async () => button('Pause factory')!.click());
    expect(onPause).toHaveBeenCalledOnce();
  });

  it('collapses Done to its count and shows a row per session', async () => {
    const rows = [
      ...Array.from({ length: 16 }, (_, i) => row(`w${i}`)),
      row('finished', { group: 'done' }),
    ];
    await render(<MissionControlList rows={rows} digest={[]} onOpen={() => {}} />);

    expect(host.querySelectorAll('[data-testid="mission-row"]')).toHaveLength(16);
    await act(async () => button('Done / idle (1)')!.click());
    expect(host.querySelectorAll('[data-testid="mission-row"]')).toHaveLength(17);
  });

  it('explains how to label an issue when there is nothing to show', async () => {
    await render(<MissionControlList rows={[]} digest={[]} onOpen={() => {}} />);
    expect(host.textContent).toContain('label');
  });

  it('answers a pending ACP permission through resolvePermission', async () => {
    await render(
      <PermissionList
        conversationId="c1"
        permissions={[
          {
            requestId: 'r1',
            toolCall: { title: 'Run <img src=x onerror=alert(1)>', rawInput: { cmd: 'ls' } },
            options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
          } as never,
        ]}
      />
    );
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain('"cmd": "ls"');

    await act(async () => button('Allow once')!.click());

    expect(resolvePermission).toHaveBeenCalledWith({
      conversationId: 'c1',
      requestId: 'r1',
      optionId: 'allow',
    });
  });

  it('renders untrusted text inert', async () => {
    const payload = [
      '<script>window.__pwned = 1</script>',
      '<img src=x onerror="window.__pwned = 1">',
      '![remote](https://example.invalid/x.png)',
      '```mermaid\ngraph TD; A-->B\n```',
      '[click](javascript:window.__pwned=1)',
    ].join('\n');
    await render(<UntrustedText text={payload} />);

    expect(host.querySelector('script, img, a, svg, iframe')).toBeNull();
    expect(host.textContent).toContain('javascript:window.__pwned=1');
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });
});

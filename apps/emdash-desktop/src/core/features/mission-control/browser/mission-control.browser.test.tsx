import '@emdash/ui/style.css';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MissionControlList } from './mission-control-list';
import { PeekDrawer } from './peek-drawer';
import { PermissionList } from './permission-list';
import { RowChips } from './row-chips';
import type { MissionRow } from './rows';
import { UntrustedText } from './untrusted-text';

const resolvePermission = vi.hoisted(() => vi.fn(async () => ({ success: true })));

vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ acp: { resolvePermission } }),
}));

const openExternal = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@core/primitives/desktop-host/browser/host-client', async (original) => ({
  ...(await original<object>()),
  openExternal,
}));

const killSession = vi.hoisted(() => vi.fn(async (_id: string) => {}));

/** Every task holds two ACP conversations, `a` and `b`. */
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: {
    get: () => ({
      conversations: new Map(['a', 'b'].map((id) => [id, { data: { id, type: 'acp' } }])),
      killSession,
    }),
  },
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: () => {} }),
}));
vi.mock('@core/primitives/wire/browser/use-remote-model-state', () => ({
  useRemoteModelState: (_c: unknown, _r: unknown, key: { conversationId: string }) => ({
    value: {
      pendingPermissions:
        key.conversationId === 'b'
          ? [
              {
                requestId: 'rb',
                toolCall: { title: 'Run' },
                options: [{ optionId: 'allow', name: 'Allow b', kind: 'allow_once' }],
              },
            ]
          : [],
    },
  }),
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
  stalledConversationIds: [],
  permissionConversationIds: [],
  ci: null,
  pr: null,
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
    killSession.mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('opens the PR of a factory job whose task has no synced pull request', async () => {
    const pr = { number: 12, url: 'https://github.com/o/r/pull/12' };
    const factory = row('job:j1', { taskId: null, pr, ci: 'green', group: 'ready_for_review' });
    await render(<RowChips row={factory} />);
    expect(host.textContent).toContain('#12');
    expect(host.textContent).toContain('CI green');
    await act(async () => button('Open PR')!.click());
    expect(openExternal).toHaveBeenCalledWith(pr.url);

    await render(<RowChips row={{ ...factory, pr: null }} />);
    expect(button('Open PR')).toBeUndefined();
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

  /** The drawer renders in a portal, outside `host`. */
  const drawerButton = (name: string) =>
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

  it('stops the stalled conversation, not the one that decides the row', async () => {
    const stalled = row('t1', {
      conversationId: 'a',
      stall: 'second',
      stalledConversationIds: ['b'],
    });
    await render(<PeekDrawer row={stalled} onClose={() => {}} />);
    await act(async () => drawerButton('Stop')!.click());
    expect(killSession.mock.calls).toEqual([['b']]);
  });

  it('answers a permission of a conversation that does not decide the row', async () => {
    const asking = row('t1', { conversationId: 'a', permissionConversationIds: ['b'] });
    await render(<PeekDrawer row={asking} onClose={() => {}} />);
    await act(async () => drawerButton('Allow b')!.click());
    expect(resolvePermission).toHaveBeenCalledWith({
      conversationId: 'b',
      requestId: 'rb',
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

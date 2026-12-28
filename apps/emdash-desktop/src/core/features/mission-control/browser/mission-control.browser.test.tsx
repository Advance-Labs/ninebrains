import '@emdash/ui/style.css';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { escalation } from '../testing/host-fixture';
import { FactoryPauseBanner, FactoryPauseButton } from './factory-pause-banner';
import { MissionControlList } from './mission-control-list';
import { PeekDrawer } from './peek-drawer';
import { PermissionList } from './permission-list';
import { ProposalDrawer } from './proposal-drawer';
import { RowChips } from './row-chips';
import type { DigestLine, MissionRow } from './rows';
import { StatsPopover } from './stats-popover';
import { UntrustedText } from './untrusted-text';

const resolvePermission = vi.hoisted(() => vi.fn(async () => ({ success: true })));

const intake = vi.hoisted(() => ({ proposal: vi.fn(), startProposal: vi.fn() }));

vi.mock('@core/features/intake/api/browser/client', () => ({
  getIntakeClient: async () => intake,
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ acp: { resolvePermission } }),
}));

const answer = vi.hoisted(() => vi.fn());
vi.mock('../api/browser/client', () => ({ getMissionControlClient: async () => ({ answer }) }));
const confirmOpenExternalLink = vi.hoisted(() => vi.fn());
vi.mock('@core/features/workbench/api/browser/open-external-link', () => ({
  confirmOpenExternalLink,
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
  hostEscalations: [],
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
    answer.mockReset().mockResolvedValue({ success: true });
    confirmOpenExternalLink.mockClear();
    openExternal.mockClear();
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

  it('shows merged unchanged over opened in the Stats popover', async () => {
    await render(
      <StatsPopover load={async () => ({ opened: 4, mergedUnchanged: 3, host: null })} />
    );
    await act(async () => button('Stats')!.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain('3 / 4'));
    expect(document.body.textContent).not.toContain('Pushes');
  });

  it('adds what the host counts to the Stats popover', async () => {
    const counted = { pushesToday: 1, pushesThisWeek: 9, pingsPerJob: 1.5 };
    const load = async () => ({
      opened: 0,
      mergedUnchanged: 0,
      host: { ...counted, medianAnswerMs: 125 * 60_000 },
    });
    await render(<StatsPopover load={load} />);
    await act(async () => button('Stats')!.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain('1 / 9'));
    expect(document.body.textContent).toContain('last 7 days: 1.5');
    expect(document.body.textContent).toContain('2 h 5 min');
  });

  it('folds the Pause and every host problem into one banner', async () => {
    const onResume = vi.fn();
    const alarm = escalation('host', { title: 'Host: disk low', body: 'Run doctor.' });
    const items = [
      { id: alarm.id, title: alarm.title, detail: alarm.body, escalation: alarm },
      { id: 'push_failing', title: 'Push notifications are failing', detail: null },
    ];
    await render(<FactoryPauseBanner reasons={null} items={[]} onResume={onResume} />);
    expect(host.textContent).toBe('');

    await render(<FactoryPauseBanner reasons={null} items={[items[1]!]} onResume={onResume} />);
    expect(host.textContent).toContain('Push notifications are failing');
    expect(button('Resume')).toBeUndefined();

    await render(<FactoryPauseBanner reasons={['$30 spent']} items={items} onResume={onResume} />);
    expect(host.querySelectorAll('[data-testid="factory-pause-banner"]')).toHaveLength(1);
    expect(host.textContent).toContain('3 things need attention');
    expect(host.textContent).not.toContain('disk low');
    expect(button('Resume')).toBeDefined();

    await act(async () => button('Show')!.click());
    expect(host.textContent).toContain('$30 spent');
    await act(async () => button('Acknowledge')!.click());
    expect(answer).toHaveBeenCalledWith({
      id: alarm.id,
      choiceId: 'ack',
      bindingHash: alarm.bindingHash,
      revision: 0,
    });
  });

  it('sends or discards a draft from the digest, and shows its texts inert', async () => {
    const hostile = 'Hi <img src=x onerror="window.__pwned = 1"> [x](javascript:alert(1))';
    const draft = escalation('draft', { untrustedText: hostile, revision: 4 });
    const line: DigestLine = {
      id: 'draft:draft-1',
      kind: 'draft',
      title: 'Reply on o/r#1',
      summary: 'A reply is suggested.',
      detail: `Reply ${hostile}`,
      url: 'https://github.com/o/r/issues/1',
      draft,
    };
    await render(<MissionControlList rows={[]} digest={[line]} onOpen={() => {}} />);
    expect(host.querySelector('img, a, script')).toBeNull();
    const boxes = [...host.querySelectorAll('[data-testid="untrusted-text"]')];
    expect(boxes.map((box) => box.textContent)).toEqual([hostile, `Reply ${hostile}`]);
    expect(boxes.some((box) => box.textContent?.includes('A reply is suggested.'))).toBe(false);
    expect(button('Send')!.dataset['tone']).toBe('destructive');
    expect(button('Later')).toBeUndefined();

    const sent = { id: 'draft-1', bindingHash: draft.bindingHash, revision: 4 };
    await act(async () => button('Send')!.click());
    expect(answer).toHaveBeenLastCalledWith({ ...sent, choiceId: 'send' });
    await act(async () => button('Discard')!.click());
    expect(answer).toHaveBeenLastCalledWith({ ...sent, choiceId: 'discard' });
  });

  it('opens a source link only over https, and only through the confirm', async () => {
    const line = (id: string, url: string): DigestLine => ({
      id,
      kind: 'event',
      title: id,
      detail: null,
      url,
    });
    await render(
      <MissionControlList
        rows={[]}
        digest={[
          line('js', 'javascript:alert(1)'),
          line('http', 'http://example.invalid/'),
          line('file', 'file:///etc/passwd'),
        ]}
        onOpen={() => {}}
      />
    );
    expect(button('Open source')).toBeUndefined();
    const url = 'https://github.com/o/r/issues/1';
    await render(<MissionControlList rows={[]} digest={[line('ok', url)]} onOpen={() => {}} />);
    await act(async () => button('Open source')!.click());
    expect(confirmOpenExternalLink).toHaveBeenCalledWith(url);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('folds a long digest behind a count', async () => {
    const digest = Array.from(
      { length: 20 },
      (_, i): DigestLine => ({
        id: `e${i}`,
        kind: 'event',
        title: `Event ${i}`,
        detail: null,
      })
    );
    await render(<MissionControlList rows={[]} digest={digest} onOpen={() => {}} />);
    expect(host.querySelectorAll('[data-testid="digest-line"]')).toHaveLength(14);
    await act(async () => button('6 more')!.click());
    expect(host.querySelectorAll('[data-testid="digest-line"]')).toHaveLength(20);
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

  it('opens the PR of a factory job whose task has no synced pull request', async () => {
    const pr = { number: 12, url: 'https://github.com/o/r/pull/12' };
    const factory = row('job:j1', { taskId: null, pr, ci: 'green', group: 'ready_for_review' });
    await render(<RowChips row={factory} />);
    expect(host.textContent).toContain('#12');
    expect(host.textContent).toContain('CI green');
    await act(async () => button('Open PR')!.click());
    // The confirm shows the full URL, and only then opens it (F20).
    expect(confirmOpenExternalLink).toHaveBeenCalledWith(pr.url);
    expect(openExternal).not.toHaveBeenCalled();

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

  describe('a proposal', () => {
    const BODY = 'Fix <img src=x onerror="window.__pwned = 1">\n[x](javascript:alert(1))';
    const line: DigestLine = { id: 'job:j1', kind: 'proposal', title: 'Fix it', detail: null };
    function Screen() {
      const [open, setOpen] = useState<string>();
      return (
        <>
          <MissionControlList rows={[]} digest={[line]} onOpen={(item) => setOpen(item.id)} />
          <ProposalDrawer
            line={open === line.id ? line : undefined}
            onClose={() => setOpen(undefined)}
          />
        </>
      );
    }
    // The drawer is a portal, outside `host`.
    const start = () =>
      [...document.querySelectorAll('button')].find((b) => b.textContent === 'Start');
    const shown = () => document.querySelector('[role="dialog"] [data-testid="untrusted-text"]');
    const alert = () => document.querySelector('[role="alert"]')?.textContent;
    const open = async (body = BODY) => {
      intake.proposal.mockReset().mockResolvedValue({ success: true, data: { body } });
      intake.startProposal.mockReset();
      await render(<Screen />);
      await act(async () => button('Fix it')!.click());
      await vi.waitFor(() => expect(shown()?.textContent).toBe(body));
    };

    it('opens from its digest line and starts exactly the body shown', async () => {
      await open();
      expect(document.querySelector('[role="dialog"] img, [role="dialog"] a')).toBeNull();
      expect(intake.proposal).toHaveBeenCalledWith({ jobId: 'j1' });

      intake.startProposal.mockResolvedValue({ success: true, data: undefined });
      await act(async () => start()!.click());
      expect(intake.startProposal).toHaveBeenCalledWith({ jobId: 'j1', body: BODY });
      await vi.waitFor(() => expect(start()).toBeUndefined());
    });

    it('says when presence was not confirmed, and can be tried again', async () => {
      await open();
      intake.startProposal.mockResolvedValue({
        success: false,
        error: { type: 'presence', message: 'Confirm it is you to start this job.' },
      });
      await act(async () => start()!.click());
      expect(alert()).toBe('Confirm it is you to start this job.');
      expect(shown()?.textContent).toBe(BODY);
      expect(start()!.disabled).toBe(false);
    });

    it('says when the proposal changed, and shows the new body', async () => {
      await open();
      intake.proposal.mockResolvedValue({ success: true, data: { body: 'new body' } });
      intake.startProposal.mockResolvedValue({
        success: false,
        error: { type: 'changed', message: 'This proposal changed. Read it again.' },
      });
      await act(async () => start()!.click());
      expect(alert()).toBe('This proposal changed. Read it again.');
      await vi.waitFor(() => expect(shown()?.textContent).toBe('new body'));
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

  it("offers Later on the host's request, never a second Allow", async () => {
    const asked = escalation('permission', { title: 'Run a command' });
    await render(<PeekDrawer row={row('t1', { hostEscalations: [asked] })} onClose={() => {}} />);
    expect(document.querySelector('[data-testid="host-escalation"]')?.textContent).toContain(
      'Run a command'
    );
    expect(drawerButton('Allow once')).toBeUndefined();
    await act(async () => drawerButton('Later')!.click());
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ choiceId: 'later' }));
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

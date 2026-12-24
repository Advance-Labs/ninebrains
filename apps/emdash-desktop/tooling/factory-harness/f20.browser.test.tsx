/**
 * F20, desktop part, in a real browser: markup from an issue, an agent or a tool call renders as
 * text on every desktop surface that shows it. The phone parts are stage C.
 *
 * Stage B's F20 is not met: no screen shows a proposal's body with Start, and "Open PR" opens with
 * no confirm. Both are pinned as they are today (the confirm in `f20-link.browser.test.tsx`). Drafts and escalations are stages C and E.
 */
import '@emdash/ui/style.css';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FactoryPauseBanner } from '@core/features/mission-control/browser/factory-pause-banner';
import { MissionControlList } from '@core/features/mission-control/browser/mission-control-list';
import { PeekDrawer } from '@core/features/mission-control/browser/peek-drawer';
import { PermissionList } from '@core/features/mission-control/browser/permission-list';
import type { MissionRow } from '@core/features/mission-control/browser/rows';

vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ acp: {} }),
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: () => {} }),
}));

const PAYLOAD = [
  '<script>window.__pwned = 1</script>',
  '<img src=x onerror="window.__pwned = 1">',
  '![remote](https://remote.invalid/x.png)',
  '```mermaid\ngraph TD; A-->B\n```',
  '[click](javascript:window.__pwned=1)',
].join('\n');

const row: MissionRow = {
  id: 'r1',
  projectId: 'p1',
  taskId: null,
  conversationId: null,
  jobId: 'j1',
  name: PAYLOAD,
  activity: PAYLOAD,
  group: 'needs_you',
  signal: 'live',
  since: Date.now(),
  tier: null,
  stall: null,
  ci: null,
};

describe('F20 untrusted text on the desktop', () => {
  let host: HTMLDivElement;
  let root: Root;
  const render = (node: ReactNode) => act(async () => root.render(node));

  /** Nothing active anywhere in the document (the drawer is a portal) and nothing fetched. */
  const expectInert = async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.body.querySelector('script, img, a, iframe, object, embed')).toBeNull();
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
    const loaded = performance.getEntriesByType('resource').map((entry) => entry.name);
    expect(loaded.filter((name) => name.includes('remote.invalid'))).toEqual([]);
    expect(document.body.textContent).toContain('[click](javascript:window.__pwned=1)');
  };

  beforeAll(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('keeps Mission Control rows and digest lines inert', async () => {
    await render(
      <MissionControlList
        rows={[row]}
        digest={[{ id: 'd1', kind: 'blocked', title: PAYLOAD, detail: PAYLOAD }]}
        onOpen={() => {}}
      />
    );
    await expectInert();
    const detail = host.querySelector('[data-testid="untrusted-text"]');
    expect(detail?.textContent).toBe(PAYLOAD);
  });

  it('keeps the peek drawer inert, with the text in its own box', async () => {
    await render(<PeekDrawer row={row} onClose={() => {}} />);
    await expectInert();
    expect(document.body.querySelector('[data-testid="untrusted-text"]')?.textContent).toBe(
      PAYLOAD
    );
  });

  it('keeps a permission with a long command and the pause banner inert', async () => {
    const command = `${'x'.repeat(5_000)} ${PAYLOAD}`;
    await render(
      <>
        <PermissionList
          conversationId="c1"
          permissions={[
            {
              requestId: 'q1',
              toolCall: { title: PAYLOAD, rawInput: { command } },
              options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
            } as never,
          ]}
        />
        <FactoryPauseBanner reasons={[PAYLOAD]} onResume={() => {}} />
      </>
    );
    await expectInert();
    // The whole input is there to read, not cut at what fits the screen.
    expect(host.textContent).toContain('x'.repeat(5_000));
  });

  // KNOWN GAP (owner V): intake has `startProposal`, but no desktop screen shows a proposal's body
  // or offers Start. When one does, this fails: render PAYLOAD in that screen here instead.
  it('KNOWN GAP: no screen shows a proposal with a Start button', () => {
    const views = Object.values(
      import.meta.glob('/src/core/features/{mission-control,intake}/browser/*.tsx', {
        query: '?raw',
        import: 'default',
        eager: true,
      })
    );
    expect(views.length).toBeGreaterThan(0);
    expect(views.join('\n')).not.toContain('startProposal');
  });
});

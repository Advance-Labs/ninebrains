import '@emdash/ui/style.css';
import { hostCapsSchema } from '@emdash/core/runtimes/factory/api';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { attentionItems } from '@core/features/mission-control/browser/attention';
import { FactoryPauseBanner } from '@core/features/mission-control/browser/factory-pause-banner';
import { MissionControlList } from '@core/features/mission-control/browser/mission-control-list';
import { buildMissionRows, digestLines } from '@core/features/mission-control/browser/rows';
import {
  digestItem,
  escalation,
  hostState,
  hostStatus,
  HOST_NOW,
} from '@core/features/mission-control/testing/host-fixture';
import { HostSettingsForm } from '@core/features/settings/browser/factory/host-settings-form';
import { ThemeProvider } from '@core/primitives/theme/browser/theme-provider';

// Writes docs/screenshots/mission-control-host-*.png and factory-host-settings-*.png. Opt-in, so
// ordinary runs never touch tracked files. The CSS is precompiled into
// __generated__/mission-control-host-tailwind.css first (features/gates/README.md, "Screenshots").
import.meta.glob('./__generated__/mission-control-host-tailwind.css', { eager: true });
vi.mock('@core/manifests/browser/modal-api', () => ({ openModal: vi.fn() }));

const SHOTS = '../../../../../../docs/screenshots';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe.skipIf(!import.meta.env.VITE_MISSION_CONTROL_HOST_SCREENSHOTS)('host screenshots', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.style.margin = '0';
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function shoot(name: string, width: number, node: ReactNode, open?: string) {
    await page.viewport(width, 900);
    document.documentElement.className = 'emlight';
    await act(async () =>
      root.render(
        <ThemeProvider theme="emlight" onThemeChange={vi.fn()}>
          <div className="emlight min-h-screen bg-background text-foreground">{node}</div>
        </ThemeProvider>
      )
    );
    if (open) {
      const button = [...host.querySelectorAll('button')].find((b) => b.textContent === open)!;
      await act(async () => button.click());
    }
    await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png` });
  }

  it.each([1440, 390])('mission control, at %i', async (width) => {
    const now = Date.now();
    const { subject } = escalation('question');
    const healthy = hostStatus();
    const state = hostState({
      status: hostStatus({ push: { ...healthy.push, activeSubscriptions: 0 } }),
      escalations: [
        escalation('host', { title: 'Host: disk is low', body: '3 GB are free. Run doctor.' }),
        escalation('question', { subject: { ...subject, taskId: 't1' } }),
        escalation('draft', {
          title: 'Reply in acme/widgets#41',
          body: 'A maintainer asked when this ships.',
          untrustedText: 'Any news on the release? <img src=x onerror=alert(1)>',
          dedupeKey: 'draft:github:acme/widgets#41',
          subject: { ...subject, url: 'https://github.com/acme/widgets/issues/41' },
        }),
      ],
      digest: [
        digestItem({
          title: 'Review requested on acme/widgets#44',
          summary: 'A small fix to the date parser.',
          url: 'https://github.com/acme/widgets/pull/44',
          count: 2,
        }),
      ],
    });
    const task = (id: string, name: string) => ({
      ...{ id, projectId: 'p1', name },
      conversations: [
        {
          ...{ id: `c-${id}`, status: 'working' as const, seen: true, isAcp: true },
          ...{ notificationType: null, lastInteractedAt: now },
        },
      ],
    });
    const rows = buildMissionRows(
      {
        tasks: [task('t1', 'Pick the date format'), task('t2', 'Speed up the import')],
        jobs: [],
        signals: new Map(),
        hostEscalations: state.escalations,
        loaded: true,
      },
      new Map(),
      now
    );
    await shoot(
      'mission-control-host',
      width,
      <>
        <FactoryPauseBanner
          reasons={null}
          items={attentionItems(state, false, HOST_NOW)}
          onResume={() => {}}
        />
        <MissionControlList rows={rows} digest={digestLines(rows, [], state)} onOpen={() => {}} />
      </>,
      'Show'
    );
  });

  it.each([1440, 390])('host settings, at %i', async (width) => {
    await shoot(
      'factory-host-settings',
      width,
      <div className="mx-auto flex max-w-3xl flex-col gap-8 p-6">
        <HostSettingsForm
          settings={{
            caps: hostCapsSchema.parse({}),
            monitor: {
              config: {
                github: { orgs: ['acme'], user: 'octocat', sendAllowed: true },
                linear: { teams: ['ACME'], sendAllowed: true },
                slack: { channels: [], dmsAndMentionsOnly: true, sendAllowed: false },
              },
              identities: { linear: 'mismatch', slack: 'bot' },
            },
          }}
          onSaveCaps={async () => true}
          onSaveMonitor={async () => true}
        />
      </div>
    );
  });
});

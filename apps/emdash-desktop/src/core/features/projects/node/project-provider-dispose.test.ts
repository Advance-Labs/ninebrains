import { describe, expect, it, vi } from 'vitest';
import { ProjectProvider } from '@core/features/projects/api/node/project-provider';

describe('closing a project', () => {
  it.each([
    { keeps: true, tmux: false, mode: 'detach' },
    { keeps: true, tmux: true, mode: 'detach' },
    { keeps: false, tmux: true, mode: 'detach' },
    { keeps: false, tmux: false, mode: 'terminate' },
  ])('shared=$keeps tmux=$tmux: sessions $mode', async ({ keeps, tmux, mode }) => {
    const teardownAllForProject = vi.fn(async () => {});
    const provider = new ProjectProvider(
      { id: 'project-1', path: '/repo' } as never,
      {
        settings: { resolveTmux: async () => ({ value: tmux }) },
        repoFacts: { dispose: async () => {} },
        keepsSessionsOnClose: async () => keeps,
      } as never,
      {} as never,
      { stop: vi.fn() } as never,
      true,
      {} as never,
      {} as never,
      {} as never,
      { teardownAllForProject },
      () => {}
    );
    await provider.dispose();
    expect(teardownAllForProject).toHaveBeenCalledWith('project-1', mode);
  });
});

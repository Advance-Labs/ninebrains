import { describe, expect, it, vi } from 'vitest';
import { confirmPresence, type PresenceDeps } from './presence';

vi.mock('electron', () => ({ BrowserWindow: vi.fn(), systemPreferences: {} }));

function deps(overrides: Partial<PresenceDeps> = {}): PresenceDeps {
  return {
    platform: 'darwin',
    canPromptTouchID: () => true,
    promptTouchID: vi.fn(async () => {}),
    typedConfirm: vi.fn(async () => false),
    ...overrides,
  };
}

describe('presence helper (R5-4)', () => {
  it('passes only after a successful Touch ID prompt', async () => {
    const d = deps();
    await expect(confirmPresence('start a job', d)).resolves.toBe(true);
    expect(d.promptTouchID).toHaveBeenCalledWith('start a job');
  });

  it('refuses a cancelled or failed prompt, without falling back to typing', async () => {
    const d = deps({ promptTouchID: vi.fn(() => Promise.reject(new Error('cancelled'))) });
    await expect(confirmPresence('start a job', d)).resolves.toBe(false);
    expect(d.typedConfirm).not.toHaveBeenCalled();
  });

  it.each([
    ['Linux', { platform: 'linux' as const }],
    ['a Mac without Touch ID', { canPromptTouchID: () => false }],
  ])('asks for a typed confirmation on %s', async (_name, overrides) => {
    const refused = deps(overrides);
    await expect(confirmPresence('send', refused)).resolves.toBe(false);
    expect(refused.promptTouchID).not.toHaveBeenCalled();

    const accepted = deps({ ...overrides, typedConfirm: vi.fn(async () => true) });
    await expect(confirmPresence('send', accepted)).resolves.toBe(true);
  });

  it('refuses when the prompt itself cannot be shown', async () => {
    const d = deps({ platform: 'linux', typedConfirm: () => Promise.reject(new Error('no ui')) });
    await expect(confirmPresence('send', d)).resolves.toBe(false);
  });
});

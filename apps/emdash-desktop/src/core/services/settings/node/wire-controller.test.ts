import { describe, expect, it, vi } from 'vitest';
import type { AppSettingsService } from './app-settings-service';
import { createAppSettingsWireController } from './wire-controller';

const captured = vi.hoisted(() => ({ impl: {} as Record<string, (input: unknown) => unknown> }));
vi.mock('@emdash/wire/rpc', async (actual) => ({
  ...(await actual<typeof import('@emdash/wire/rpc')>()),
  createController: (_contract: unknown, impl: typeof captured.impl) => (captured.impl = impl),
}));

describe('app settings wire controller', () => {
  it('refuses renderer writes to the factory Pause record (R5-4)', async () => {
    const service = { update: vi.fn(), reset: vi.fn(), resetField: vi.fn() };
    createAppSettingsWireController(service as unknown as AppSettingsService, {} as never);
    const input = { key: 'ninebrains.factoryState', value: {}, field: 'pause' };
    for (const call of ['update', 'reset', 'resetField']) {
      await expect(captured.impl[call]!(input)).rejects.toThrow(/cannot be changed/);
    }
    expect(service.update).not.toHaveBeenCalled();
    expect(service.reset).not.toHaveBeenCalled();
    expect(service.resetField).not.toHaveBeenCalled();
  });
});

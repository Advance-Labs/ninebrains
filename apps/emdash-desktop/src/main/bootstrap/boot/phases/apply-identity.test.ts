import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAppConfig } from '../../core/config';
import { applyIdentity } from './apply-identity';

const app = vi.hoisted(() => ({
  setName: vi.fn(),
  setPath: vi.fn(),
  setAboutPanelOptions: vi.fn(),
  getPath: () => '/appData',
}));
vi.mock('electron', () => ({ app }));

beforeEach(() => app.setName.mockClear());

describe('applyIdentity', () => {
  it('gives a dev build its own safeStorage item name and profile (C11)', () => {
    const config = loadAppConfig({});
    applyIdentity({ ...config, isDev: true });
    expect(app.setName).toHaveBeenCalledWith(`${config.identity.productName} Dev`);

    applyIdentity({ ...config, isDev: false });
    expect(app.setName).toHaveBeenLastCalledWith(config.identity.productName);
  });
});

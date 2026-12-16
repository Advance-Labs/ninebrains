import { describe, expect, it } from 'vitest';
import { catalogWorkerSpec } from './worker-spec';

describe('catalogWorkerSpec', () => {
  it('keeps default restart for the durable catalog with a 3s shutdown grace', () => {
    const env = { PATH: '/usr/bin' };
    const [component, options] = catalogWorkerSpec({
      executable: '/w/catalog.mjs',
      env,
      databasePath: '/data/catalog.db',
    });
    expect(component.id).toBe('catalog');
    expect(options.name).toBe('catalog');
    expect(options.executable).toBe('/w/catalog.mjs');
    expect(options.env).toBe(env);
    expect(options.supervision).toBeUndefined();
    expect(options.shutdownGraceMs).toBe(3_000);
    expect(component.configSchema.parse(options.config)).toEqual({
      databasePath: '/data/catalog.db',
    });
  });
});

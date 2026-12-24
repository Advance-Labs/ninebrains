import { describe, expect, it } from 'vitest';
import canary from '../../../electron-builder.canary.config.ts';
import stable from '../../../electron-builder.config.ts';

describe.each([
  ['stable', stable],
  ['canary', canary],
])('%s release fuses (C11)', (_name, config) => {
  it('closes the inspector, NODE_OPTIONS and unpacked-code routes', () => {
    expect(config.electronFuses).toMatchObject({
      enableCookieEncryption: true,
      enableNodeCliInspectArguments: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
    });
  });

  // C11 open (H-11): workers (child_process.fork), the ACP adapters and brain-mcp all run this binary
  // with ELECTRON_RUN_AS_NODE. Turning the fuse off today breaks them. See fuses.ts.
  it('keeps RunAsNode on until nothing needs it', () => {
    expect(config.electronFuses?.runAsNode).toBe(true);
  });
});

describe('profiling build', () => {
  it('is separately named, keeps inspect on and publishes nothing', async () => {
    process.env.VITE_BUILD = 'profiling';
    const { default: config } = await import('../../../electron-builder.profiling.config.ts');
    delete process.env.VITE_BUILD;
    expect(config.appId).not.toBe(stable.appId);
    expect(config.productName).toBe('Ninebrains Profiling');
    expect(config.publish).toBeNull();
    expect(config.electronFuses?.enableNodeCliInspectArguments).toBe(true);
  });
});

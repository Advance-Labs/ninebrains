/**
 * Ninebrains: the dev-only profiling build (software factory H-10). A packaged app with the Node
 * inspector left on, under its own name, profile and Keychain item, never published or
 * auto-updated. Build with `pnpm run package:profiling`; never install it for daily use.
 */
import type { Configuration } from 'electron-builder';
import base from './electron-builder.config.ts';
import { RELEASE_FUSES } from './scripts/release/lib/fuses.ts';

// The bundle reads VITE_BUILD too: without it the app would use the release profile with inspect on.
if (process.env.VITE_BUILD !== 'profiling') {
  throw new Error('Build the profiling app with VITE_BUILD=profiling');
}

const config: Configuration = {
  ...base,
  appId: 'dev.advancelabs.ninebrains.profiling',
  productName: 'Ninebrains Profiling',
  executableName: 'Ninebrains Profiling',
  artifactName: 'Ninebrains-Profiling-${version}-${os}-${arch}.${ext}',
  directories: { output: 'release/profiling' },
  publish: null,
  electronFuses: { ...RELEASE_FUSES, enableNodeCliInspectArguments: true },
};

export default config;

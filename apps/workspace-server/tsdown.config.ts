import { defineConfig } from 'tsdown';
import { workspaceWorkerBuildInputs } from './src/gateway/worker-manifest.js';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    ...workspaceWorkerBuildInputs(),
  },
  format: ['esm'],
  outputOptions: {
    codeSplitting: true,
  },
  // Ninebrains: `ws` tries two native add-ons that no artifact ships, and package.ts refuses a bundle
  // that names them. These are its own switches; it then uses its JavaScript versions.
  define: {
    'process.env.WS_NO_BUFFER_UTIL': '"1"',
    'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
  },
  dts: false,
  sourcemap: true,
  clean: true,
  deps: {
    alwaysBundle: [/.*/],
    neverBundle: ['node-pty', 'better-sqlite3', '@parcel/watcher'],
    onlyBundle: false,
  },
});

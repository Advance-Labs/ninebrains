import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Ninebrains: the system-Node copy, as in packages/core; the root one may be built for Electron.
    alias: {
      'better-sqlite3': resolve(
        __dirname,
        '../emdash-desktop/tooling/node-deps/node_modules/better-sqlite3'
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
  },
});

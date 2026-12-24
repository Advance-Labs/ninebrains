import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// The same escape hatch the desktop config has: CI skips browser projects.
const skipBrowser = process.env.EMDASH_TEST_SKIP_BROWSER === 'true';

export default defineConfig({
  resolve: { conditions: ['development'] },
  test: {
    projects: [
      { extends: true, test: { name: 'node', include: ['src/**/*.test.ts'] } },
      ...(skipBrowser
        ? []
        : [
            {
              extends: true as const,
              // The browser tests run the in-memory host in the page; `@emdash/wire`'s server half
              // reads `process.env`. The app itself ships only the client.
              define: { 'process.env': '{}' },
              optimizeDeps: { include: ['react/jsx-dev-runtime', 'react-dom/client'] },
              test: {
                name: 'browser',
                include: ['src/**/*.browser.test.tsx'],
                testTimeout: 15_000,
                browser: {
                  enabled: true,
                  provider: playwright(),
                  headless: true,
                  screenshotFailures: false,
                  instances: [
                    { browser: 'chromium' as const, viewport: { width: 390, height: 844 } },
                  ],
                },
              },
            },
          ]),
    ],
  },
});

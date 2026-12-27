import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const dist = resolve(import.meta.dirname, 'dist');

/**
 * The second build pass (`--mode sw`), so the worker is one file that shares no chunk with the page.
 * Names it `sw.<hash>.js` (the gateway and the page pin it) and gives it the list of files to cache.
 * The hash covers that list, so any new build is a new worker.
 */
function serviceWorker(): Plugin {
  let fileName = '';
  return {
    name: 'nb-service-worker',
    generateBundle(_options, bundle) {
      const worker = Object.values(bundle).find((file) => file.type === 'chunk');
      if (!worker || worker.imports.length) return this.error('the worker must be one file');
      const shell = readdirSync(dist, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => `/${relative(dist, join(entry.parentPath, entry.name))}`)
        .sort();
      const source = `const __SHELL__ = ${JSON.stringify(shell)};\n${worker.code}`;
      fileName = `sw.${createHash('sha256').update(source).digest('hex').slice(0, 12)}.js`;
      delete bundle[worker.fileName];
      this.emitFile({ type: 'asset', fileName, source });
    },
    writeBundle() {
      const page = join(dist, 'index.html');
      writeFileSync(page, readFileSync(page, 'utf8').replace('__SW__', `/${fileName}`));
    },
  };
}

/**
 * `@emdash/ui`'s stylesheet inlines its webfonts as `data:` URLs, and the CSP has no `font-src`, so
 * no font can load at all. Drop the rules: the phone uses the system font, and 130 KB less.
 */
const noWebfonts: Plugin = {
  name: 'nb-no-webfonts',
  enforce: 'post',
  generateBundle(_options, bundle) {
    for (const file of Object.values(bundle)) {
      if (file.type === 'asset' && file.fileName.endsWith('.css')) {
        file.source = String(file.source).replace(/@font-face\s*\{[^}]*\}/g, '');
      }
    }
  },
};

export default defineConfig(({ mode }) =>
  mode === 'sw'
    ? {
        plugins: [serviceWorker()],
        publicDir: false,
        build: {
          emptyOutDir: false,
          rollupOptions: { input: resolve(import.meta.dirname, 'src/sw/sw.ts') },
        },
      }
    : {
        plugins: [react(), noWebfonts],
        resolve: {
          alias: {
            'lucide-react/dynamic': resolve(import.meta.dirname, 'src/lib/no-dynamic-icons.ts'),
          },
        },
        // The CSP allows no inline script or style, and no data: URLs.
        build: { modulePreload: { polyfill: false }, assetsInlineLimit: 0 },
      }
);

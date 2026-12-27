/** The build must stay under 500 KB gzipped (brief M, "Done when") and, for the CSP, hold no `data:` URL. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = join(import.meta.dirname, '../dist');
const files = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name));
const inlined = files.filter(
  (file) => file.endsWith('.css') && /url\(["']?data:/.test(readFileSync(file, 'utf8'))
);
if (inlined.length) throw new Error(`the CSP blocks the data: URLs in ${inlined.join(', ')}`);
const bytes = files.reduce((sum, file) => sum + gzipSync(readFileSync(file)).length, 0);
console.log(`mobile: ${(bytes / 1024).toFixed(1)} KB gzipped`);
if (bytes > 500 * 1024) process.exit(1);

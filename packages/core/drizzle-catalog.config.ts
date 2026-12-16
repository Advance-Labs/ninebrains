import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/runtimes/catalog/node/persistence/schema.ts',
  out: './src/runtimes/catalog/node/persistence/migrations',
  dialect: 'sqlite',
  strict: true,
  verbose: true,
});

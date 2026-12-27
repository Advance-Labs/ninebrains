import { restoreCatalog } from '../daemon/catalog-backup';
import { workspaceServerRuntimePaths } from '../runtime/paths';
import type { FactoryCommand } from './types';

/** `restore <file>`: puts a `catalog.db` backup back (R5-11). Run as `dev`, server stopped. */
export const run: FactoryCommand = async ({ serve, args }) => {
  const [file, ...rest] = args ?? [];
  if (file === undefined || rest.length > 0) throw new Error('usage: restore <file>');

  const socketPath = serve.kind === 'socket' ? serve.path : undefined;
  const databasePath = workspaceServerRuntimePaths(socketPath).catalogDatabase;
  await restoreCatalog({ file, databasePath, socketPath });
  process.stdout.write(`restored ${databasePath} from ${file}\n`);
};

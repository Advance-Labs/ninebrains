import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceServerRuntimePaths } from './paths';

describe('workspaceServerRuntimePaths', () => {
  it('places state beside a custom socket instead of in its parent directory', () => {
    const paths = workspaceServerRuntimePaths('/tmp/emdash-test/workspace.sock');

    expect(paths.rootDirectory).toBe('/tmp/emdash-test');
    expect(paths.stateDirectory).toBe('/tmp/emdash-test/state');
  });

  it('keeps the conventional run and state directories as siblings', () => {
    const root = join('/tmp', 'emdash-test');
    const paths = workspaceServerRuntimePaths(join(root, 'run', 'workspace.sock'));

    expect(paths.rootDirectory).toBe(root);
    expect(paths.stateDirectory).toBe(join(root, 'state'));
    expect(paths.catalogDatabase).toBe(join(root, 'state', 'catalog.db'));
    for (const path of [
      paths.tuiAgentsHookEndpointFile,
      paths.tuiAgentsImagesDirectory,
      paths.terminalsImagesDirectory,
      paths.terminalsSurvivorsFile,
    ]) {
      expect(path.startsWith(join(root, 'state'))).toBe(true);
    }
    // Each runtime deletes what it does not recognize in its own directory.
    expect(paths.terminalsImagesDirectory).not.toBe(paths.tuiAgentsImagesDirectory);
  });
});

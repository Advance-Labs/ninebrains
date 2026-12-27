import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@emdash/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostDeps } from '../../api/services';
import { createSecrets } from './index';

describe('createSecrets', () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  // The host lays out <root>/state and <root>/secrets as siblings.
  it('reads the secrets directory next to the state directory', async () => {
    root = await mkdtemp(join(tmpdir(), 'factory-secrets-'));
    await mkdir(join(root, 'secrets'), { mode: 0o700 });
    await writeFile(join(root, 'secrets', 'github-sentinel-app.pem'), 'value\n', { mode: 0o600 });
    const secrets = createSecrets({ config: { stateDir: join(root, 'state') } } as HostDeps);
    expect(await secrets.get('github-sentinel-app.pem')).toEqual(ok('value'));
  });
});

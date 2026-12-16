import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { channelPointerPath, parseChannelPointer } from '@emdash/core/workspace-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stageGitHubRelease } from './github-release';
import { expectedArtifactNames } from './upload-helpers';

const workflowPath = resolve(
  import.meta.dirname,
  '../../../.github/workflows/release-workspace-server.yml'
);
// Read as text: importing it would pull the desktop's path aliases into this package.
const installerPath = resolve(
  import.meta.dirname,
  '../../emdash-desktop/src/core/services/hosts/node/workspace-server/provision/installer.ts'
);
const version = '1.2.3';

describe('GitHub workspace-server releases', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nb-github-release-'));
    await mkdir(join(root, 'artifacts'));
    await writeFile(join(root, 'install.sh'), '#!/bin/sh\n');
    for (const name of expectedArtifactNames(version).filter((name) => name.endsWith('.gz'))) {
      await writeFile(join(root, 'artifacts', name), name);
      const checksum = createHash('sha256').update(name).digest('hex');
      await writeFile(join(root, 'artifacts', `${name}.sha256`), `${checksum}  ${name}\n`);
    }
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const stage = () =>
    stageGitHubRelease({
      version,
      channel: 'stable',
      protocolVersion: '9.1.0',
      artifactsDirectory: join(root, 'artifacts'),
      installScript: join(root, 'install.sh'),
      outputDirectory: join(root, 'out'),
    });

  it('puts every file where the desktop downloads it', async () => {
    const staged = await stage();
    const download = 'https://github.com/Advance-Labs/ninebrains/releases/download';
    const versionFiles = await readdir(staged.versionDirectory);
    const [pointer] = await readdir(staged.channelDirectory);

    expect(versionFiles.sort()).toEqual([...expectedArtifactNames(version), 'install.sh'].sort());
    const baseUrl = /DEFAULT_WORKSPACE_SERVER_INSTALL_BASE_URL =\s*'(.+?)'/.exec(
      await readFile(installerPath, 'utf8')
    )?.[1];

    // The desktop appends `<version>/install.sh` and channelPointerPath() to its base URL.
    expect(`${download}/${staged.versionTag}/install.sh`).toBe(`${baseUrl}/${version}/install.sh`);
    expect(`${download}/${staged.channelTag}/${pointer}`).toBe(
      `${baseUrl}/${channelPointerPath('stable', 9)}`
    );
    expect(
      parseChannelPointer(await readFile(join(staged.channelDirectory, pointer ?? ''), 'utf8'), 9)
    ).toEqual({
      success: true,
      data: { artifactVersion: version, protocolVersion: '9.1.0' },
    });
  });

  it('refuses a missing artifact, a stray one and a wrong checksum', async () => {
    const [archive = ''] = expectedArtifactNames(version);
    await writeFile(join(root, 'artifacts', archive), 'tampered');
    await expect(stage()).rejects.toThrow(`Checksum mismatch for ${archive}`);
    await writeFile(join(root, 'artifacts/other.tar.gz'), '');
    await expect(stage()).rejects.toThrow('unexpected: other.tar.gz');
    await rm(join(root, 'artifacts', archive));
    await expect(stage()).rejects.toThrow(`missing: ${archive}`);
  });
});

describe('release-workspace-server.yml', () => {
  it('is manual only and pins every action to a commit', async () => {
    const workflow = (await readFile(workflowPath, 'utf8')).replaceAll('\r\n', '\n');
    const triggers = /^on:\n((?: .*\n|\n)+)/m.exec(workflow)?.[1] ?? '';
    const uses = [...workflow.matchAll(/uses: (.+)/g)].map((match) => match[1]);

    expect([...triggers.matchAll(/^ {2}(\w+):/gm)].map((match) => match[1])).toEqual([
      'workflow_dispatch',
    ]);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w./-]+@[a-f0-9]{40} # v/);
  });

  it('gives write access and a token only to the steps that publish', async () => {
    const workflow = (await readFile(workflowPath, 'utf8')).replaceAll('\r\n', '\n');
    const jobs = workflow.slice(workflow.indexOf('\njobs:\n')).split(/^ {2}(?=[\w-]+:\n)/m);
    const writers = jobs.filter((job) => job.includes(': write'));
    const checkouts = workflow.match(/uses: actions\/checkout@.*\n.*\n.*/g) ?? [];

    expect(writers.map((job) => job.split(':')[0])).toEqual(['publish']);
    expect(writers[0]).not.toMatch(/checkout@|pnpm|\bnode /);
    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) expect(checkout).toContain('persist-credentials: false');
    // A step's env is indented by ten spaces; a job's by six.
    for (const line of workflow.match(/^.*GH_TOKEN:.*$/gm) ?? []) {
      expect(line).toMatch(/^ {10}GH_TOKEN/);
    }
  });

  it('never marks a release Latest and publishes the pointer after the version', async () => {
    const workflow = await readFile(workflowPath, 'utf8');
    const publishing = workflow
      .split('\n')
      .filter((line) => /gh release create|gh release edit .*--draft=false/.test(line));

    expect(publishing).toHaveLength(3);
    for (const line of publishing) expect(line).toContain('--prerelease --latest=false');
    expect(workflow.indexOf('gh release edit "$VERSION_TAG"')).toBeLessThan(
      workflow.indexOf('gh release upload "$CHANNEL_TAG"')
    );
  });
});

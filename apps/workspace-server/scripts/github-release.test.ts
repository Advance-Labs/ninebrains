import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { channelPointerPath, parseChannelPointer } from '@emdash/core/workspace-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { stageGitHubRelease } from './github-release';
import { expectedArtifactNames } from './upload-helpers';

const repository = resolve(import.meta.dirname, '../../..');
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

// Ninebrains: agents cannot push workflow files, so O-05's changes ship as patches that Lucas applies.
// These judge the workflows with the patches applied, before and after he does. Once applied, delete
// the patches and the apply step, so a revert cannot hide.
describe('workflows', () => {
  let temp: string;
  let release: string;
  let hostImage: string;

  beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), 'nb-workflows-'));
    await cp(join(repository, '.github/workflows'), join(temp, '.github/workflows'), {
      recursive: true,
    });
    for (const name of ['release-workspace-server', 'host-image']) {
      const patch = join(repository, `agents/plans/software-factory/patches/O-05-${name}.patch`);
      const apply = (...args: string[]) =>
        execFileSync('git', ['apply', ...args, patch], { cwd: temp, stdio: 'pipe' });
      try {
        apply('--check');
      } catch {
        continue; // Already applied, or stale: the assertions judge the files either way.
      }
      apply();
    }
    const read = async (name: string) =>
      (await readFile(join(temp, '.github/workflows', name), 'utf8')).replaceAll('\r\n', '\n');
    release = await read('release-workspace-server.yml');
    hostImage = await read('host-image.yml');
  });

  afterAll(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  const jobsOf = (workflow: string) =>
    new Map(
      workflow
        .slice(workflow.indexOf('\njobs:\n'))
        .split(/^ {2}(?=[\w-]+:\n)/m)
        .slice(1)
        .map((job) => [job.split(':')[0] ?? '', job])
    );

  it('are manual only, pin every action to a commit and keep no checkout credential', () => {
    for (const workflow of [release, hostImage]) {
      const triggers = /^on:\n((?: .*\n|\n)+)/m.exec(workflow)?.[1] ?? '';
      const uses = [...workflow.matchAll(/uses: (.+)/g)].map((match) => match[1]);
      const checkouts = workflow.match(/uses: actions\/checkout@.*\n.*\n.*/g) ?? [];

      expect([...triggers.matchAll(/^ {2}(\w+):/gm)].map((match) => match[1])).toEqual([
        'workflow_dispatch',
      ]);
      expect(uses.length).toBeGreaterThan(0);
      for (const action of uses) expect(action).toMatch(/^[\w./-]+@[a-f0-9]{40} # v/);
      expect(checkouts.length).toBeGreaterThan(0);
      for (const checkout of checkouts) expect(checkout).toContain('persist-credentials: false');
      expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    }
  });

  it('give write access and a token only to the release steps that need them', () => {
    const writes = [...jobsOf(release)].flatMap(([name, job]) =>
      [...job.matchAll(/^ {6}([\w-]+: write)$/gm)].map((match) => `${name} ${match[1]}`)
    );

    expect(writes).toEqual([
      'attest id-token: write',
      'attest attestations: write',
      'publish contents: write',
    ]);
    for (const name of ['attest', 'publish']) {
      expect(jobsOf(release).get(name)).not.toMatch(/checkout@|pnpm|\bnode /);
    }
    // A step's env is indented by ten spaces; a job's by six.
    for (const line of release.match(/^.*GH_TOKEN:.*$/gm) ?? []) {
      expect(line).toMatch(/^ {10}GH_TOKEN/);
    }
    expect(hostImage).not.toMatch(/: write|GH_TOKEN|secrets\.|gh release/);
  });

  it('publish the phone app in an attested version that is never rewritten or Latest', () => {
    const publishing = release
      .split('\n')
      .filter((line) => /gh release create|gh release edit .*--draft=false/.test(line));

    expect(publishing).toHaveLength(2);
    for (const line of publishing) {
      expect(line).toContain('"$VERSION_TAG"');
      expect(line).toContain('--prerelease --latest=false');
    }
    expect(release).not.toMatch(/CHANNEL_TAG|channelTag|verify-pointer/);
    expect(jobsOf(release).get('build')).toMatch(/nx build @emdash\/mobile[^]*--mobile /);
    expect(jobsOf(release).get('attest')).toMatch(/needs: stage\n[^]*attest-build-provenance@/);
    expect(jobsOf(release).get('publish')).toContain('needs: [preflight, stage, attest]');
    expect(jobsOf(release).get('verify')).toMatch(
      /gh attestation verify (?:.*\\\n)+.*--source-ref "\$GITHUB_REF"/
    );
  });

  it('tell Lucas to pin only a hash that the workflow on main attested', async () => {
    const hostGuide = await readFile(
      join(repository, 'apps/workspace-server/docs/host-image.md'),
      'utf8'
    );

    // Without the ref, a copy of the workflow edited on any branch would pass.
    expect(hostGuide).toMatch(
      /gh attestation verify (?:.*\\\n)+.*--source-ref refs\/heads\/main &&\n/
    );
  });

  it('boot the host image and run the installer tests on GitHub-hosted Ubuntu 24.04', () => {
    const jobs = [...jobsOf(hostImage).values()];

    expect(jobs).toHaveLength(2);
    for (const job of jobs) expect(job).toMatch(/^ {4}runs-on: ubuntu-24\.04$/m);
    expect(hostImage).toContain('--device /dev/kvm');
    expect(hostImage).toContain('image/boot-test.sh');
    expect(hostImage).toContain('Invoke-Pester -Path apps/workspace-server/host-setup -CI');
    // The seed is the test's own: it must not be mistaken for one that suits a real host.
    expect(hostImage).toMatch(/!.*\/seed\.iso\n/);
  });
});

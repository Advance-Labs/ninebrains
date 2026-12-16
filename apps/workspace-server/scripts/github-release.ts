import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  channelPointerPath,
  protocolMajor,
  serializeChannelPointer,
  type ReleaseChannel,
} from '@emdash/core/workspace-server';
import {
  expectedArtifactNames,
  parseArtifactChecksum,
  validateReleaseVersion,
} from './upload-helpers';

/**
 * A GitHub release asset lives at `releases/download/<tag>/<name>`. The desktop appends
 * `<version>/<file>` and `channels/<channel>/protocol-<major>.json` to
 * `releases/download/workspace-server`, so everything before the file name has to be the tag.
 */
const TAG_PREFIX = 'workspace-server';

export type StagedGitHubRelease = {
  versionTag: string;
  versionDirectory: string;
  channelTag: string;
  channelDirectory: string;
};

/** Checks the built artifacts and lays out one directory of assets per release. */
export async function stageGitHubRelease(options: {
  version: string;
  channel: ReleaseChannel;
  protocolVersion: string;
  artifactsDirectory: string;
  installScript: string;
  outputDirectory: string;
}): Promise<StagedGitHubRelease> {
  validateReleaseVersion(options.version);
  const expected = expectedArtifactNames(options.version);
  const actual = (await readdir(options.artifactsDirectory)).filter((name) =>
    /\.tar\.gz(?:\.sha256)?$/.test(name)
  );
  const missing = expected.filter((name) => !actual.includes(name));
  const unexpected = actual.filter((name) => !expected.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `Release artifacts do not match ${options.version} ` +
        `(missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`
    );
  }
  for (const archive of expected.filter((name) => name.endsWith('.tar.gz'))) {
    const archivePath = join(options.artifactsDirectory, archive);
    const declared = parseArtifactChecksum(
      await readFile(`${archivePath}.sha256`, 'utf8'),
      archive
    );
    const computed = createHash('sha256')
      .update(await readFile(archivePath))
      .digest('hex');
    if (declared !== computed) throw new Error(`Checksum mismatch for ${archive}`);
  }

  const pointerPath = channelPointerPath(options.channel, protocolMajor(options.protocolVersion));
  const staged: StagedGitHubRelease = {
    versionTag: `${TAG_PREFIX}/${options.version}`,
    versionDirectory: join(options.outputDirectory, 'version'),
    channelTag: `${TAG_PREFIX}/${dirname(pointerPath)}`,
    channelDirectory: join(options.outputDirectory, 'channel'),
  };
  await mkdir(staged.versionDirectory, { recursive: true });
  await mkdir(staged.channelDirectory, { recursive: true });
  for (const name of expected) {
    await copyFile(join(options.artifactsDirectory, name), join(staged.versionDirectory, name));
  }
  await copyFile(options.installScript, join(staged.versionDirectory, 'install.sh'));
  await writeFile(
    join(staged.channelDirectory, basename(pointerPath)),
    serializeChannelPointer({
      artifactVersion: options.version,
      protocolVersion: options.protocolVersion,
    })
  );
  return staged;
}

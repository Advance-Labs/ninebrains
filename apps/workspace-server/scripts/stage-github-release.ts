import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION } from '@emdash/core/workspace-server';
import { stageGitHubRelease } from './github-release.ts';
import { parseUploadArgs } from './upload-helpers.ts';

const appDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Usage: stage-github-release.ts --channel <channel> --version <version>. Prints GITHUB_OUTPUT lines. */
async function main(): Promise<void> {
  const { version, channels } = parseUploadArgs(process.argv.slice(2));
  const [channel, ...extraChannels] = channels;
  if (version === undefined || channel === undefined || extraChannels.length > 0) {
    throw new Error('--version and exactly one --channel are required');
  }
  const staged = await stageGitHubRelease({
    version,
    channel,
    protocolVersion: PROTOCOL_VERSION,
    artifactsDirectory: join(appDirectory, 'dist-artifacts'),
    installScript: join(appDirectory, 'install.sh'),
    outputDirectory: join(appDirectory, 'dist-release'),
  });
  process.stdout.write(
    Object.entries(staged)
      .map(([key, value]) => `${key}=${value}\n`)
      .join('')
  );
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `workspace-server release staging failed: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exit(1);
});

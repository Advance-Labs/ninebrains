import { parseArgs } from 'node:util';
import { copyDatabases, requestEscalationExpiry, restoreDatabases } from '../daemon/host-databases';
import { finishOnSignals, requireRoot, systemHost } from '../daemon/host-system';
import { upgradeServer, upgradeTools } from '../daemon/host-upgrade';
import type { FactoryCommand } from './types';

const USAGE = `usage: upgrade <version> --sha256 <hash> [--base-url <url>]
       upgrade --tools <versions.lock>

Take the hash from \`gh attestation verify\` on your own computer, never from the release.`;

/** Steps `upgrade` runs as a database's owner. They only touch that user's own files. */
const ownerSteps: Record<string, (args: string[]) => Promise<unknown>> = {
  'copy-db': ([slot, ...paths]) => copyDatabases(slot!, paths),
  'restore-db': async ([slot, ...paths]) => {
    for (const name of await restoreDatabases(slot!, paths)) process.stdout.write(`${name}\n`);
  },
  'expire-escalations': ([stateDir]) => requestEscalationExpiry(stateDir!),
};

/** `upgrade`: a pinned server or new tools on the host image (O-06), by `admin` with sudo. */
export const run: FactoryCommand = async ({ args = [] }) => {
  const step = ownerSteps[args[0] ?? ''];
  if (step) return void (await step(args.slice(1)));

  const { version, sha256, baseUrl, tools } = parseUpgradeArgs(args);
  requireRoot('upgrade');
  finishOnSignals();
  const host = systemHost();
  if (tools !== undefined) await upgradeTools(host, tools);
  else await upgradeServer(host, { version: version!, sha256: sha256!, baseUrl });
  host.log('upgraded; `rollback` goes back');
};

export function parseUpgradeArgs(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      sha256: { type: 'string' },
      'base-url': { type: 'string' },
      tools: { type: 'string' },
    },
  });
  const { sha256, tools, 'base-url': baseUrl } = values;
  const [version, ...rest] = positionals;
  if (tools !== undefined) {
    if (version ?? sha256 ?? baseUrl) throw new Error(USAGE);
    return { tools };
  }
  if (version === undefined || rest.length > 0) throw new Error(USAGE);
  // It becomes a directory name: the same shape as build.sh accepts, so no slash and no `..`.
  if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]+)?$/.test(version)) {
    throw new Error(`invalid version '${version}'`);
  }
  if (sha256 === undefined) throw new Error(`--sha256 is required\n${USAGE}`);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('invalid --sha256');
  if (baseUrl !== undefined && !/^(https:\/\/|file:\/\/\/)./.test(baseUrl)) {
    throw new Error('--base-url must start with https:// or file:///');
  }
  return { version, sha256, baseUrl: baseUrl?.replace(/\/+$/, '') };
}

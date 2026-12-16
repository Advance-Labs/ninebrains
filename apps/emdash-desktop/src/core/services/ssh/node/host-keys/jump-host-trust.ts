import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SshHostKeyEntry } from '@core/primitives/ssh/api';
import { expandHomePath } from '../config/expand-home-path';
import type { ResolvedSshConfig } from '../config/resolve-ssh-config';
import { parseProxyJumpSpec, type ProxyJumpHop } from '../transport/proxy-jump-spec';
import { findKnownHostKeys, knownHostName, removeKnownHost } from './known-hosts';

/** Relative on purpose: see `JumpHostSshConfig`. */
export const MANAGED_KNOWN_HOSTS = 'known_hosts';

/**
 * OpenSSH passes `-F` on to the `ssh` it starts for each earlier hop, but without quoting it. A
 * path with a space ("Application Support") would break, so `ssh` runs in `cwd` with a bare name.
 */
export type JumpHostSshConfig = {
  cwd: string;
  file: string;
  /** Why some hops could not be checked, for the error when OpenSSH refuses one of them. */
  unchecked?: readonly string[];
};

export interface JumpHostTrustOptions {
  /** Ninebrains' own directory for generated OpenSSH files. */
  stateDir: string;
  resolveSshConfig(alias: string): Promise<ResolvedSshConfig>;
  /** Config files the generated one includes; overridden by tests. */
  includeConfigs?: readonly string[];
  /** The user's own known_hosts files; overridden by tests. */
  userKnownHosts?: readonly string[];
}

type JumpHost = {
  /** As written in the ProxyJump value; what an OpenSSH `Host` line matches. */
  alias: string;
  host: string;
  port: number;
  knownName: string;
  /** Never accept a new key: the user says so, or we could not read what the user says. */
  strict: boolean;
  knownHostsFiles: string[];
};

const MAX_HOPS = 16;
const SYSTEM_KNOWN_HOSTS = '/etc/ssh/ssh_known_hosts';
const DEFAULT_USER_KNOWN_HOSTS = ['~/.ssh/known_hosts', '~/.ssh/known_hosts2'];

/**
 * ProxyJump hops are dialed by the system `ssh`, which keeps the user's keys, agents and nested
 * proxies working. Trust is enforced by giving it a config that always checks host keys:
 *
 * - a hop with any trusted key must match it (`yes`);
 * - an unknown hop is recorded on first use (`accept-new`);
 * - a hop whose settings we could not read, or that we did not expect, must already be trusted
 *   (`yes`). It may be known, or set to `yes` by the user, under a name we did not see.
 *
 * `accept-new` alone is not enough: it also accepts a known host that offers a new key type.
 */
export class JumpHostTrust {
  private readonly userKnownHosts: readonly string[];

  constructor(private readonly options: JumpHostTrustOptions) {
    this.userKnownHosts = options.userKnownHosts ?? DEFAULT_USER_KNOWN_HOSTS;
  }

  async prepare(jumpSpec: string): Promise<JumpHostSshConfig> {
    const { hops, unchecked } = await this.resolveHops(jumpSpec);
    const explicit = new Set(hops.filter((hop) => hop.strict).map((hop) => hop.alias));
    const strict = new Map<string, boolean>();
    for (const hop of hops) {
      const known = explicit.has(hop.alias) || (await this.isKnown(hop));
      // One alias can appear with two ports but has one `Host` line; unknown must still be usable.
      strict.set(hop.alias, (strict.get(hop.alias) ?? true) && known);
    }
    const content = this.render(
      [...strict].filter(([, isStrict]) => !isStrict).map(([alias]) => alias),
      [...new Set(hops.flatMap((hop) => hop.knownHostsFiles))]
    );
    const file = `ssh_config-${createHash('sha256').update(content).digest('hex').slice(0, 16)}`;
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    await this.writeAtomic(file, content);
    return { cwd: this.options.stateDir, file, ...(unchecked.length > 0 ? { unchecked } : {}) };
  }

  /** Trusted keys of the hops in front of a machine, for display. */
  async describe(jumpSpec: string): Promise<SshHostKeyEntry[]> {
    const managed = await this.readManaged();
    return await Promise.all(
      (await this.resolveHops(jumpSpec)).hops.map(async (hop) => {
        const trusted = findKnownHostKeys(managed, hop.knownName)[0] ?? null;
        return {
          role: 'jump' as const,
          host: hop.host,
          port: hop.port,
          trusted,
          ...(!trusted && (await this.isKnown(hop)) ? { trustedByOpenSsh: true } : {}),
        };
      })
    );
  }

  /** Removes a hop from Ninebrains' file only; the user's own known_hosts is never edited. */
  async forget(host: string, port: number): Promise<void> {
    const current = await this.readManaged();
    if (!current) return;
    const next = removeKnownHost(current, knownHostName(host, port));
    if (next !== current) await this.writeAtomic(MANAGED_KNOWN_HOSTS, next);
  }

  private async resolveHops(jumpSpec: string): Promise<{ hops: JumpHost[]; unchecked: string[] }> {
    const hops: JumpHost[] = [];
    const unchecked: string[] = [];
    const visited = new Set<string>();
    const visit = async (jumps: ProxyJumpHop[]): Promise<void> => {
      for (const jump of jumps) {
        const id = `${jump.host}:${jump.port ?? ''}`;
        if (visited.has(id)) continue;
        const alias = jump.host.replace(/^ssh:\/\//, '').replace(/^\[(.*)\]$/, '$1');
        if (visited.size >= MAX_HOPS) {
          unchecked.push(`${alias} comes after the first ${MAX_HOPS} jump hosts`);
          // The same alias may be a checked hop on another port.
          for (const hop of hops) if (hop.alias === alias) hop.strict = true;
          continue;
        }
        visited.add(id);
        const resolved = await this.options.resolveSshConfig(alias).catch(() => undefined);
        if (!resolved?.hostname) unchecked.push(`the SSH settings of ${alias} could not be read`);
        const host = resolved?.hostKeyAlias || resolved?.hostname || alias;
        const port = resolved?.hostKeyAlias ? 22 : (jump.port ?? resolved?.port ?? 22);
        // A hop may itself sit behind hops from the user's SSH config.
        if (resolved?.proxyJump) {
          const nested = parseHops(resolved.proxyJump);
          if (nested) await visit(nested);
          else unchecked.push(`the ProxyJump setting of ${alias} could not be read`);
        }
        hops.push({
          alias,
          host,
          port,
          knownName: knownHostName(host, port),
          strict: !resolved?.hostname || resolved.strictHostKeyChecking === true,
          knownHostsFiles: resolved?.userKnownHostsFiles ?? [],
        });
      }
    };
    await visit(parseProxyJumpSpec(jumpSpec));
    return { hops, unchecked: [...new Set(unchecked)] };
  }

  private async isKnown(hop: JumpHost): Promise<boolean> {
    if (findKnownHostKeys(await this.readManaged(), hop.knownName).length > 0) return true;
    for (const file of new Set([
      ...this.userKnownHosts,
      ...hop.knownHostsFiles,
      SYSTEM_KNOWN_HOSTS,
    ])) {
      const content = await readOptional(expandHomePath(file));
      if (findKnownHostKeys(content, hop.knownName).length > 0) return true;
    }
    return false;
  }

  /** Throws when the file exists but cannot be read: unknown must not mean "trust anything". */
  private async readManaged(): Promise<string> {
    return await readIfExists(join(this.options.stateDir, MANAGED_KNOWN_HOSTS));
  }

  private render(newAliases: string[], knownHostsFiles: string[]): string {
    const userFiles = [...new Set([...this.userKnownHosts, ...knownHostsFiles])].filter(isQuotable);
    const includes = (this.options.includeConfigs ?? defaultIncludeConfigs()).filter(isQuotable);
    // OpenSSH keeps the first value it sees, so these win over everything included below.
    return [
      '# Generated by Ninebrains for jump hosts. Edit ~/.ssh/config instead.',
      `UserKnownHostsFile ${[MANAGED_KNOWN_HOSTS, ...userFiles.map(quote)].join(' ')}`,
      'HashKnownHosts no',
      'CheckHostIP no',
      'UpdateHostKeys no',
      // Quieter levels hide the reason a hop was refused.
      'LogLevel INFO',
      ...(newAliases.length > 0
        ? [`Host ${newAliases.join(' ')}`, '  StrictHostKeyChecking accept-new']
        : []),
      // Also covers every hop that is not listed because it could not be checked.
      'Host *',
      '  StrictHostKeyChecking yes',
      ...includes.map((file) => `Include ${quote(file)}`),
      '',
    ].join('\n');
  }

  private async writeAtomic(file: string, content: string): Promise<void> {
    const target = join(this.options.stateDir, file);
    if ((await readIfExists(target)) === content) return;
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, content, { mode: 0o600 });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

/** `-F` makes OpenSSH skip its usual files, so the generated config includes them. */
function defaultIncludeConfigs(): string[] {
  const programData = process.platform === 'win32' ? process.env.ProgramData : undefined;
  return [
    '~/.ssh/config',
    '/etc/ssh/ssh_config',
    ...(programData ? [`${programData.replace(/\\/g, '/')}/ssh/ssh_config`] : []),
  ];
}

function isQuotable(path: string): boolean {
  return !/["\r\n]/.test(path);
}

function quote(path: string): string {
  return `"${path}"`;
}

/** Null for the forms only OpenSSH understands, such as `ssh://` addresses. */
function parseHops(spec: string): ProxyJumpHop[] | null {
  try {
    return parseProxyJumpSpec(spec);
  } catch {
    return null;
  }
}

async function readIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** For the user's files, which may be missing, special or unreadable to us. */
async function readOptional(path: string): Promise<string> {
  return await readFile(path, 'utf8').catch(() => '');
}

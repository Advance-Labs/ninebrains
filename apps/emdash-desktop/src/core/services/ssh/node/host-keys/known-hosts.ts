// Minimal reader for OpenSSH known_hosts files. OpenSSH itself does the verification; this only
// answers "is this host already known?" and edits the file Ninebrains owns.
import { createHmac } from 'node:crypto';
import type { SshHostKey } from '@core/primitives/ssh/api';
import { describeHostKey } from './host-key';

type KnownHostLine = { patterns: string; key: SshHostKey };

/** The name OpenSSH stores for a host: bare on port 22, `[host]:port` otherwise. */
export function knownHostName(host: string, port: number): string {
  return port === 22 ? host.toLowerCase() : `[${host.toLowerCase()}]:${port}`;
}

export function findKnownHostKeys(content: string, name: string): SshHostKey[] {
  return content
    .split(/\r?\n/)
    .map(parseLine)
    .filter((line): line is KnownHostLine => line !== null && matches(line.patterns, name))
    .map((line) => line.key);
}

export function removeKnownHost(content: string, name: string): string {
  return content
    .split(/\r?\n/)
    .filter((raw) => {
      const line = parseLine(raw);
      return line === null || !matches(line.patterns, name);
    })
    .join('\n');
}

function parseLine(raw: string): KnownHostLine | null {
  const line = raw.trim();
  // `@cert-authority` and `@revoked` lines do not pin an individual host key.
  if (!line || line.startsWith('#') || line.startsWith('@')) return null;
  const [patterns, , encoded] = line.split(/\s+/);
  if (!patterns || !encoded) return null;
  try {
    return { patterns, key: describeHostKey(Buffer.from(encoded, 'base64')) };
  } catch {
    return null;
  }
}

function matches(patterns: string, name: string): boolean {
  if (patterns.startsWith('|1|')) {
    const [, , salt, hash] = patterns.split('|');
    if (!salt || !hash) return false;
    return createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash;
  }
  let matched = false;
  for (const entry of patterns.toLowerCase().split(',')) {
    const negated = entry.startsWith('!');
    if (!globMatches(negated ? entry.slice(1) : entry, name)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

function globMatches(pattern: string, name: string): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${source}$`).test(name);
}

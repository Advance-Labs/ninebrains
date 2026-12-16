import { describe, expect, it } from 'vitest';
import { findKnownHostKeys, knownHostName, removeKnownHost } from './known-hosts';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f';

describe('known_hosts', () => {
  it('brackets a name only for a non-default port', () => {
    expect(knownHostName('Example.com', 22)).toBe('example.com');
    expect(knownHostName('example.com', 2222)).toBe('[example.com]:2222');
  });

  it('matches exact names, lists and patterns, but not other ports', () => {
    const content = `# note\n\na.test,b.test ${KEY}\n*.corp.test ${KEY}\n[a.test]:2222 ${KEY}\n`;
    expect(findKnownHostKeys(content, 'b.test')).toHaveLength(1);
    expect(findKnownHostKeys(content, 'x.corp.test')).toHaveLength(1);
    expect(findKnownHostKeys(content, '[b.test]:2222')).toHaveLength(0);
  });

  it('removes only the named host', () => {
    const content = `a.test ${KEY}\nb.test ${KEY}\n`;
    expect(removeKnownHost(content, 'a.test')).toBe(`b.test ${KEY}\n`);
    expect(removeKnownHost(content, 'missing.test')).toBe(content);
  });
});

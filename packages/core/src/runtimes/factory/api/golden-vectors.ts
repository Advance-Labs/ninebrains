/**
 * Golden vectors for the hashes both ends must agree on. Computed with `node:crypto` over
 * hand-written canonical JSON, so they do not depend on the code under test.
 */
import type { BoundPayload, VerdictBinding } from './escalations';

export const goldenVectors = {
  bound: {
    type: 'tool',
    provider: 'claude',
    toolName: 'Bash',
    toolCallId: 'call-1',
    inputJson: '{"command":"ls"}',
    sessionEpoch: 'e1',
  } satisfies BoundPayload,
  bindingHash: '87ae77b8f710c2727aa21187941e81ba124cf2653704896f722b3b83f87d053a',
  binding: {
    requestId: 'req-1',
    choiceId: 'allow-once',
    bindingHash: '87ae77b8f710c2727aa21187941e81ba124cf2653704896f722b3b83f87d053a',
    revision: 0,
    deviceId: 'phone-1',
    expiresAt: 1_800_000_000_000,
    nonce: 'nonce-nonce-nonce-nonce',
  } satisfies VerdictBinding,
  challengeHex: '077cc3b01eafeba296922668101540b5cb2a65547ea73c27b970aae1db367b8b',
  credentialId: 'credential-id',
  publicKeyCose: 'public-key-cose',
  fingerprint: '980 352',
};

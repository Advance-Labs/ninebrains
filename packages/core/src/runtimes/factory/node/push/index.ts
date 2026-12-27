/**
 * Owner: N-05 (Web Push, contracts §3.4 and §3.7). Encrypts and sends one payload to one phone; what
 * is sent and when is `../delivery`'s decision.
 *
 * `web-push` encrypts and signs; `fetch` sends, because the library's own sender does not tell a
 * subscription it cannot use from a network failure.
 */
import { err, ok } from '@emdash/shared';
import { generateRequestDetails, generateVAPIDKeys, getVapidHeaders } from 'web-push';
import { z } from 'zod';
import { pushPayloadSchema } from '../../api/devices';
import type { PushSender, SecretStore } from '../../api/ports';
import type { HostDeps } from '../../api/services';

const KEY_NAME = 'vapid-private.jwk';
const SEND_TIMEOUT_MS = 10_000;

const coordinate = z.string().regex(/^[\w-]{43}$/); // 32 bytes, base64url
const vapidJwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: coordinate,
  y: coordinate,
  d: coordinate,
});
type VapidJwk = z.infer<typeof vapidJwkSchema>;

interface Vapid {
  subject: string;
  publicKey: string;
  privateKey: string;
}

export function createPush({ config, secrets }: HostDeps & { secrets: SecretStore }): PushSender {
  const subject = config.vapidSubject;

  /** Throws a message that never quotes the stored text. */
  const storedJwk = async (): Promise<VapidJwk> => {
    const stored = await secrets.get(KEY_NAME);
    if (stored.success) {
      try {
        return vapidJwkSchema.parse(JSON.parse(stored.data));
      } catch {
        throw new Error(`${KEY_NAME} is not a P-256 private JWK`);
      }
    }
    // Only a key that is not there is made: replacing one would cut off every subscribed phone.
    if (stored.error !== 'missing') throw new Error(`${KEY_NAME}: ${stored.error}`);
    const made = generateVAPIDKeys();
    const point = Buffer.from(made.publicKey, 'base64url');
    const jwk: VapidJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
      d: made.privateKey,
    };
    const saved = await secrets.set(KEY_NAME, JSON.stringify(jwk));
    if (!saved.success) throw new Error(`${KEY_NAME}: ${saved.error}`);
    return jwk;
  };

  const load = async (): Promise<Vapid | null> => {
    if (!subject) return null; // push is not configured on this host
    try {
      const { x, y, d } = await storedJwk();
      const point = [Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')];
      const publicKey = Buffer.concat(point).toString('base64url');
      // Signs once, so a bad subject or key shows here and not as a bad subscription in `send`.
      getVapidHeaders('https://web.push.apple.com', subject, publicKey, d, 'aes128gcm');
      return { subject, publicKey, privateKey: d };
    } catch (error) {
      console.error('factory push is off:', error instanceof Error ? error.message : 'unknown');
      return null;
    }
  };

  let loading: Promise<Vapid | null> | null = null;
  /** One load at a time, so two callers never make two keys; a failed one is tried again. */
  const vapid = () => {
    loading ??= load().then((loaded) => {
      if (!loaded) loading = null;
      return loaded;
    });
    return loading;
  };
  void vapid();

  return {
    applicationServerKey: async () => (await vapid())?.publicKey ?? null,

    async send(sub, payload, { urgency, ttlSec }) {
      const text = JSON.stringify(pushPayloadSchema.parse(payload)); // an extra key throws
      const vapidDetails = await vapid();
      if (!vapidDetails) return err('rejected');

      let request;
      try {
        const { endpoint, p256dh, auth } = sub;
        request = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, text, {
          vapidDetails,
          urgency,
          TTL: ttlSec,
        });
      } catch {
        return err('gone'); // keys nothing can be encrypted for: the phone must subscribe again
      }

      let status: number;
      try {
        const response = await fetch(request.endpoint, {
          method: request.method,
          headers: request.headers,
          body: new Uint8Array(request.body),
          redirect: 'manual', // a redirect would leave the endpoint allowlist
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        status = response.status;
        await response.body?.cancel();
      } catch {
        return err('network');
      }
      if (status >= 200 && status < 300) return ok();
      if (status === 404 || status === 410) return err('gone');
      return err(status === 429 || status >= 500 ? 'network' : 'rejected');
    },
  };
}

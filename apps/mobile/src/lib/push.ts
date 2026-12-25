/** Subscribes to push, again whenever the host's `applicationServerKey` changed (§3.4). */
import {
  fromBase64Url,
  toBase64Url,
  type PushSubscription,
} from '@emdash/core/runtimes/factory/api';

export async function ensurePush(
  manager: Pick<PushManager, 'getSubscription' | 'subscribe'>,
  applicationServerKey: string
): Promise<PushSubscription> {
  let subscription = await manager.getSubscription();
  const used = subscription?.options.applicationServerKey;
  if (subscription && (!used || toBase64Url(new Uint8Array(used)) !== applicationServerKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await manager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: fromBase64Url(applicationServerKey),
  });
  const { endpoint, keys } = subscription.toJSON();
  return { endpoint: endpoint!, p256dh: keys!.p256dh!, auth: keys!.auth! };
}

/**
 * Only the worker this build shipped may control the origin (SEC-50). Registering at `/` replaces
 * whatever script is there; unregistering that one instead would drop its push subscription.
 */
export async function pinServiceWorker(
  container: Pick<ServiceWorkerContainer, 'getRegistrations' | 'register'>,
  expected: string
): Promise<ServiceWorkerRegistration> {
  for (const registration of await container.getRegistrations()) {
    if (new URL(registration.scope).pathname !== '/') await registration.unregister();
  }
  return container.register(expected);
}

/** The one record this phone keeps, in IndexedDB so the service worker can read it too. */

export interface StoredDevice {
  deviceId: string;
  /** The bearer token. The host holds only its hash. */
  token: string;
  fingerprint: string;
  /** The passkey this phone paired with, base64url: the only one it signs with. */
  credentialId: string;
  /** The desktop has activated it: a `hello` with the token has succeeded. */
  active: boolean;
}

async function withStore<T = unknown>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('ninebrains', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('kv', mode);
      const request = run(transaction.objectStore('kv'));
      transaction.oncomplete = () => resolve(request.result as T);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export async function loadDevice(): Promise<StoredDevice | null> {
  const value = await withStore('readonly', (store) => store.get('device'));
  return (value as StoredDevice | undefined) ?? null;
}

export async function saveDevice(device: StoredDevice | null): Promise<void> {
  await withStore('readwrite', (store) =>
    device ? store.put(device, 'device') : store.delete('device')
  );
}

import { VaultError, type CipherBox, type WrappedKey } from "./crypto";

export interface EncryptedVault {
  version: 1;
  keyId: string;
  commit: string;
  wrapped: WrappedKey;
  catalog: CipherBox;
  deals: Record<string, CipherBox>;
}

export interface VaultStorage {
  read(account: string): Promise<EncryptedVault | null>;
  /** Check the revision and write in the same transaction. No stale tab may overwrite a newer write. */
  write(account: string, expectedCommit: string | null, next: EncryptedVault, signal?: AbortSignal): Promise<void>;
}

const DATABASE = "autheo-close-desk-vault";
const STORE = "vaults";

function storageError(error?: DOMException | null) {
  if (error?.name === "QuotaExceededError") {
    return new VaultError("This browser has no room for the change. Export a backup and free some space, then try again.", "storage");
  }
  return new VaultError("Encrypted storage is unavailable or the change could not be saved in this browser.", "storage");
}

async function connect() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB?.open(DATABASE, 1);
    if (!request) {
      reject(storageError());
      return;
    }
    let blocked = false;
    request.onupgradeneeded = () => {
      if (blocked) {
        request.transaction?.abort();
        return;
      }
      request.result.createObjectStore(STORE);
    };
    request.onblocked = () => {
      blocked = true;
      reject(new VaultError("Another tab is blocking encrypted storage. Close that tab and try again.", "storage"));
    };
    request.onerror = () => reject(storageError(request.error));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
  });
}

export const vaultStorage: VaultStorage = {
  async read(account) {
    const db = await connect();
    try {
      return await new Promise<EncryptedVault | null>((resolve, reject) => {
        const request = db.transaction(STORE).objectStore(STORE).get(account);
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(storageError(request.error));
      });
    } finally {
      db.close();
    }
  },

  async write(account, expectedCommit, next, signal) {
    const db = await connect();
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new VaultError("The vault was locked.", "locked"));
          return;
        }
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        let failure: VaultError | undefined;
        function abort() {
          failure = new VaultError("The vault was locked.", "locked");
          try { tx.abort(); } catch { /* The transaction has already ended. */ }
        }
        function finish() { signal?.removeEventListener("abort", abort); }
        signal?.addEventListener("abort", abort, { once: true });

        tx.oncomplete = () => { finish(); resolve(); };
        tx.onabort = () => { finish(); reject(failure ?? storageError(tx.error)); };
        const current = store.get(account);
        current.onsuccess = () => {
          if ((current.result?.commit ?? null) !== expectedCommit) {
            failure = new VaultError("The vault changed in another tab. Try again with the latest saved deals.", "conflict");
            tx.abort();
            return;
          }
          store.put(next, account);
        };
      });
    } finally {
      db.close();
    }
  },
};

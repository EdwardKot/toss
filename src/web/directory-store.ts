import type { DirectoryHandleLike } from "./receiver-transfer.js";

export interface PersistedDirectoryHandle extends DirectoryHandleLike {
  readonly name: string;
  queryPermission?(options?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
  requestPermission?(options?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
}

const DB_NAME = "toss-preferences";
const STORE_NAME = "handles";
const RECEIVE_DIR_KEY = "receive-directory";

function openDatabase(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.addEventListener("upgradeneeded", () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      });
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => resolve(undefined));
    } catch {
      resolve(undefined);
    }
  });
}

export async function loadSavedDirectoryHandle(): Promise<PersistedDirectoryHandle | undefined> {
  const db = await openDatabase();
  if (!db) {
    return undefined;
  }
  try {
    return await new Promise<PersistedDirectoryHandle | undefined>((resolve) => {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const request = transaction.objectStore(STORE_NAME).get(RECEIVE_DIR_KEY);
      request.addEventListener("success", () => {
        const value = request.result as PersistedDirectoryHandle | undefined;
        resolve(
          value &&
            typeof value.name === "string" &&
            typeof value.getFileHandle === "function"
            ? value
            : undefined,
        );
      });
      request.addEventListener("error", () => resolve(undefined));
    });
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

export async function saveDirectoryHandle(handle: PersistedDirectoryHandle): Promise<void> {
  const db = await openDatabase();
  if (!db) {
    return;
  }
  try {
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).put(handle, RECEIVE_DIR_KEY);
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("error", () => resolve());
      transaction.addEventListener("abort", () => resolve());
    });
  } catch {
    // Ignore storage quota or private-mode restrictions.
  } finally {
    db.close();
  }
}

export async function clearSavedDirectoryHandle(): Promise<void> {
  const db = await openDatabase();
  if (!db) {
    return;
  }
  try {
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).delete(RECEIVE_DIR_KEY);
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("error", () => resolve());
      transaction.addEventListener("abort", () => resolve());
    });
  } catch {
    // Ignore storage restrictions.
  } finally {
    db.close();
  }
}

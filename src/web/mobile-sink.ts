import type {
  DirectoryHandleLike,
  FileHandleLike,
  WritableFileLike,
} from "./receiver-transfer.js";

export interface OpfsFileHandleLike {
  createWritable?(): Promise<WritableFileLike>;
  getFile(): Promise<Blob>;
}

export interface OpfsDirectoryLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

export interface SavedDownload {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  triggerDownload(): void;
  dispose(): void;
}

interface DownloadDirectoryOptions {
  onSaved(item: SavedDownload): void;
  getOpfsRoot?: () => Promise<OpfsDirectoryLike | undefined>;
  triggerAnchor?: (url: string, name: string) => void;
}

function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function defaultGetOpfsRoot(): Promise<OpfsDirectoryLike | undefined> {
  if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") {
    return undefined;
  }
  try {
    return await navigator.storage.getDirectory() as unknown as OpfsDirectoryLike;
  } catch {
    return undefined;
  }
}

function defaultTriggerAnchor(url: string, name: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

export class DownloadDirectory implements DirectoryHandleLike {
  readonly #onSaved: (item: SavedDownload) => void;
  readonly #getOpfsRoot: () => Promise<OpfsDirectoryLike | undefined>;
  readonly #triggerAnchor: (url: string, name: string) => void;
  readonly #activeTempKeys = new Map<string, { root: OpfsDirectoryLike; key: string }>();
  readonly #savedItems = new Set<SavedDownload>();

  constructor(options: DownloadDirectoryOptions) {
    this.#onSaved = options.onSaved;
    this.#getOpfsRoot = options.getOpfsRoot ?? defaultGetOpfsRoot;
    this.#triggerAnchor = options.triggerAnchor ?? defaultTriggerAnchor;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
    if (!options?.create) {
      // OS Downloads handles filename deduplication; never block on prior downloads.
      throw new DOMException("Not found", "NotFoundError");
    }

    return {
      createWritable: async (): Promise<WritableFileLike> => {
        const opfs = await this.#tryCreateOpfsWritable(name);
        if (opfs) {
          return opfs;
        }
        return this.#createMemoryWritable(name);
      },
    };
  }

  async removeEntry(name: string): Promise<void> {
    const active = this.#activeTempKeys.get(name);
    if (!active) {
      return;
    }
    this.#activeTempKeys.delete(name);
    try {
      await active.root.removeEntry(active.key);
    } catch {
      // Ignore cleanup failures for already-removed temp files.
    }
  }

  disposeAll(): void {
    for (const item of [...this.#savedItems]) {
      item.dispose();
    }
    this.#savedItems.clear();
  }

  async #tryCreateOpfsWritable(name: string): Promise<WritableFileLike | undefined> {
    const root = await this.#getOpfsRoot();
    if (!root) {
      return undefined;
    }

    const tempKey = `toss-${randomKey()}`;
    let handle: OpfsFileHandleLike;
    let inner: WritableFileLike;
    try {
      handle = await root.getFileHandle(tempKey, { create: true });
      if (typeof handle.createWritable !== "function") {
        await root.removeEntry(tempKey).catch(() => {});
        return undefined;
      }
      inner = await handle.createWritable();
    } catch {
      await root.removeEntry(tempKey).catch(() => {});
      return undefined;
    }

    this.#activeTempKeys.set(name, { root, key: tempKey });
    let closed = false;

    return {
      write: (data) => inner.write(data),
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        await inner.close();
        this.#activeTempKeys.delete(name);
        let blob: Blob;
        try {
          blob = await handle.getFile();
        } catch (error) {
          await root.removeEntry(tempKey).catch(() => {});
          throw error;
        }
        this.#finalizeDownload(name, blob, () => {
          void root.removeEntry(tempKey).catch(() => {});
        });
      },
      abort: async (reason?: unknown) => {
        if (closed) {
          return;
        }
        closed = true;
        try {
          await inner.abort(reason);
        } finally {
          this.#activeTempKeys.delete(name);
          await root.removeEntry(tempKey).catch(() => {});
        }
      },
    };
  }

  #createMemoryWritable(name: string): WritableFileLike {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let closed = false;

    return {
      write: async (data) => {
        const view = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
        copy.set(view);
        chunks.push(copy);
      },
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        const blob = new Blob(chunks);
        chunks.length = 0;
        this.#finalizeDownload(name, blob);
      },
      abort: async () => {
        closed = true;
        chunks.length = 0;
      },
    };
  }

  #finalizeDownload(name: string, blob: Blob, onDispose?: () => void): void {
    const url = URL.createObjectURL(blob);
    let disposed = false;

    const item: SavedDownload = {
      id: randomKey(),
      name,
      size: blob.size,
      triggerDownload: () => {
        if (disposed) {
          return;
        }
        this.#triggerAnchor(url, name);
      },
      dispose: () => {
        if (disposed) {
          return;
        }
        disposed = true;
        this.#savedItems.delete(item);
        URL.revokeObjectURL(url);
        onDispose?.();
      },
    };

    this.#savedItems.add(item);
    item.triggerDownload();
    this.#onSaved(item);
  }
}

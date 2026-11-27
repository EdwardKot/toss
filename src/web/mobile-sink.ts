import type {
  DirectoryHandleLike,
  FileHandleLike,
  WritableFileLike,
} from "./receiver-transfer.js";
import {
  buildStoreZipBlob,
  createCrc32,
  formatZipArchiveName,
} from "./store-zip.js";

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
  batchZip?: boolean;
  archiveName?: () => string;
  getOpfsRoot?: () => Promise<OpfsDirectoryLike | undefined>;
  triggerAnchor?: (url: string, name: string) => void;
}

interface StagedBatchFile {
  readonly name: string;
  readonly blob: Blob;
  readonly crc32: number;
  readonly cleanup?: () => void;
}

function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function asUint8Array(data: BufferSource): Uint8Array<ArrayBuffer> {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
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
  readonly #batchZip: boolean;
  readonly #archiveName: () => string;
  readonly #getOpfsRoot: () => Promise<OpfsDirectoryLike | undefined>;
  readonly #triggerAnchor: (url: string, name: string) => void;
  readonly #activeTempKeys = new Map<string, { root: OpfsDirectoryLike; key: string }>();
  readonly #savedItems = new Set<SavedDownload>();
  #zipCurrentBatch = false;
  #stagedFiles: StagedBatchFile[] = [];

  constructor(options: DownloadDirectoryOptions) {
    this.#onSaved = options.onSaved;
    this.#batchZip = options.batchZip ?? false;
    this.#archiveName = options.archiveName ?? formatZipArchiveName;
    this.#getOpfsRoot = options.getOpfsRoot ?? defaultGetOpfsRoot;
    this.#triggerAnchor = options.triggerAnchor ?? defaultTriggerAnchor;
  }

  beginBatch(batch: { fileCount: number; totalBytes: number }): void {
    this.abortBatch();
    this.#zipCurrentBatch = this.#batchZip && batch.fileCount >= 2;
  }

  commitBatch(): void {
    if (!this.#zipCurrentBatch) {
      return;
    }
    const entries = this.#stagedFiles;
    this.#stagedFiles = [];
    this.#zipCurrentBatch = false;
    if (entries.length === 0) {
      return;
    }

    const cleanupAll = () => {
      for (const entry of entries) {
        entry.cleanup?.();
      }
    };
    try {
      const zipBlob = buildStoreZipBlob(
        entries.map((entry) => ({
          name: entry.name,
          blob: entry.blob,
          crc32: entry.crc32,
        })),
      );
      this.#finalizeDownload(this.#archiveName(), zipBlob, cleanupAll);
    } catch (error) {
      cleanupAll();
      throw error;
    }
  }

  abortBatch(): void {
    this.#zipCurrentBatch = false;
    for (const entry of this.#stagedFiles.splice(0)) {
      entry.cleanup?.();
    }
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
    if (!options?.create) {
      // OS Downloads handles filename deduplication; never block on prior downloads.
      throw new DOMException("Not found", "NotFoundError");
    }

    const stageForZip = this.#zipCurrentBatch;
    return {
      createWritable: async (): Promise<WritableFileLike> => {
        const opfs = await this.#tryCreateOpfsWritable(name, stageForZip);
        if (opfs) {
          return opfs;
        }
        return this.#createMemoryWritable(name, stageForZip);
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
    this.abortBatch();
    for (const item of [...this.#savedItems]) {
      item.dispose();
    }
    this.#savedItems.clear();
  }

  async #tryCreateOpfsWritable(
    name: string,
    stageForZip: boolean,
  ): Promise<WritableFileLike | undefined> {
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
    const crc = stageForZip ? createCrc32() : undefined;
    let closed = false;

    return {
      write: async (data) => {
        if (crc) {
          crc.update(asUint8Array(data));
        }
        await inner.write(data);
      },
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
        const cleanup = () => {
          void root.removeEntry(tempKey).catch(() => {});
        };
        if (stageForZip && crc) {
          this.#stagedFiles.push({ name, blob, crc32: crc.digest(), cleanup });
        } else {
          this.#finalizeDownload(name, blob, cleanup);
        }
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

  #createMemoryWritable(name: string, stageForZip: boolean): WritableFileLike {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const crc = stageForZip ? createCrc32() : undefined;
    let closed = false;

    return {
      write: async (data) => {
        const view = asUint8Array(data);
        const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
        copy.set(view);
        crc?.update(copy);
        chunks.push(copy);
      },
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        const blob = new Blob(chunks);
        chunks.length = 0;
        if (stageForZip && crc) {
          this.#stagedFiles.push({ name, blob, crc32: crc.digest() });
        } else {
          this.#finalizeDownload(name, blob);
        }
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

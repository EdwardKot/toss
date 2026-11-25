import assert from "node:assert/strict";
import test from "node:test";
import {
  DownloadDirectory,
  type OpfsDirectoryLike,
  type SavedDownload,
} from "./mobile-sink.js";
import type { WritableFileLike } from "./receiver-transfer.js";

class FakeOpfsDirectory implements OpfsDirectoryLike {
  readonly files = new Map<string, Uint8Array>();

  async getFileHandle(name: string, options?: { create?: boolean }) {
    if (!this.files.has(name) && !options?.create) {
      throw new DOMException("Not found", "NotFoundError");
    }
    if (!this.files.has(name)) {
      this.files.set(name, new Uint8Array());
    }
    return {
      createWritable: async (): Promise<WritableFileLike> => {
        const chunks: Uint8Array[] = [];
        return {
          write: async (data) => {
            const view = ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(data);
            chunks.push(view.slice());
          },
          close: async () => {
            const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const joined = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              joined.set(chunk, offset);
              offset += chunk.byteLength;
            }
            this.files.set(name, joined);
          },
          abort: async () => {
            chunks.length = 0;
          },
        };
      },
      getFile: async () => {
        const bytes = this.files.get(name) ?? new Uint8Array();
        const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        copy.set(bytes);
        return new Blob([copy]);
      },
    };
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
  }
}

test("streams files via OPFS, triggers download, and cleans temp storage on dispose", async () => {
  const opfs = new FakeOpfsDirectory();
  const saved: SavedDownload[] = [];
  const downloads: Array<{ url: string; name: string }> = [];

  const directory = new DownloadDirectory({
    onSaved: (item) => saved.push(item),
    getOpfsRoot: async () => opfs,
    triggerAnchor: (url, name) => downloads.push({ url, name }),
  });

  await assert.rejects(
    directory.getFileHandle("IMG_0001.jpg"),
    (error: unknown) => error instanceof DOMException && error.name === "NotFoundError",
  );

  const handle = await directory.getFileHandle("IMG_0001.jpg", { create: true });
  const writable = await handle.createWritable();
  await writable.write(new Uint8Array([1, 2, 3, 4]));
  await writable.close();

  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.name, "IMG_0001.jpg");
  assert.equal(saved[0]?.size, 4);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0]?.name, "IMG_0001.jpg");
  assert.equal(opfs.files.size, 1);

  saved[0]?.triggerDownload();
  assert.equal(downloads.length, 2);

  directory.disposeAll();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(opfs.files.size, 0);
});

test("cleans OPFS temporary file on abort", async () => {
  const opfs = new FakeOpfsDirectory();
  const directory = new DownloadDirectory({
    onSaved() {},
    getOpfsRoot: async () => opfs,
    triggerAnchor() {},
  });

  const handle = await directory.getFileHandle("partial.bin", { create: true });
  const writable = await handle.createWritable();
  await writable.write(new Uint8Array([9, 8]));
  assert.equal(opfs.files.size, 1);

  await writable.abort("cancelled");
  assert.equal(opfs.files.size, 0);
});

test("falls back to Blob download when OPFS is unavailable", async () => {
  const saved: SavedDownload[] = [];
  const downloads: string[] = [];
  const directory = new DownloadDirectory({
    onSaved: (item) => saved.push(item),
    getOpfsRoot: async () => undefined,
    triggerAnchor: (_url, name) => downloads.push(name),
  });

  const handle = await directory.getFileHandle("notes.pdf", { create: true });
  const writable = await handle.createWritable();
  await writable.write(new Uint8Array([11, 22, 33]));
  await writable.close();

  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.size, 3);
  assert.deepEqual(downloads, ["notes.pdf"]);
  directory.disposeAll();
});

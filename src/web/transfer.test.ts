import assert from "node:assert/strict";
import test from "node:test";
import {
  ReceiverTransfer,
  type DirectoryHandleLike,
  type WritableFileLike,
} from "./receiver-transfer.js";
import { SenderTransfer } from "./sender-transfer.js";

class FakeDataChannel extends EventTarget {
  readonly label: string;
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryMessages = 0;
  drainEvents = 0;
  closeAfterBinary: number | undefined;
  peer?: FakeDataChannel;
  #drainScheduled = false;

  constructor(label = "toss") {
    super();
    this.label = label;
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    const delivered = data instanceof ArrayBuffer ? data.slice(0) : data;
    if (data instanceof ArrayBuffer) {
      this.binaryMessages += 1;
      this.bufferedAmount += data.byteLength;
      if (this.binaryMessages === this.closeAfterBinary) {
        this.close();
        return;
      }
      if (this.bufferedAmount > 4 * 1024 * 1024 && !this.#drainScheduled) {
        this.#drainScheduled = true;
        queueMicrotask(() => {
          this.bufferedAmount = 0;
          this.drainEvents += 1;
          this.#drainScheduled = false;
          this.dispatchEvent(new Event("bufferedamountlow"));
        });
      }
    }
    queueMicrotask(() => {
      this.peer?.dispatchEvent(new MessageEvent("message", { data: delivered }));
    });
  }

  close(): void {
    if (this.readyState === "closed") {
      return;
    }
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
    this.peer?.closeFromPeer();
  }

  closeFromPeer(): void {
    if (this.readyState === "closed") {
      return;
    }
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
}

class MemoryDirectory implements DirectoryHandleLike {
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
            const bytes = ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(data);
            chunks.push(bytes.slice());
          },
          close: async () => {
            const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const joined = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
              joined.set(chunk, offset);
              offset += chunk.byteLength;
            }
            this.files.set(name, joined);
          },
          abort: async () => {},
        };
      },
    };
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
  }
}

function photo(name: string, bytes: number[]): File {
  return photoBytes(name, new Uint8Array(bytes));
}

function photoBytes(name: string, bytes: Uint8Array): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: "image/jpeg" });
  Object.defineProperties(blob, {
    name: { value: name },
    lastModified: { value: 1_786_518_000_000 },
  });
  return blob as File;
}

function channelPair(label = "toss"): [FakeDataChannel, FakeDataChannel] {
  const left = new FakeDataChannel(label);
  const right = new FakeDataChannel(label);
  left.peer = right;
  right.peer = left;
  return [left, right];
}

test("transfers multiple photos in order and confirms exact bytes", async () => {
  const [senderChannel, receiverChannel] = channelPair();
  const directory = new MemoryDirectory();
  let completedFiles = 0;
  new ReceiverTransfer(receiverChannel as unknown as RTCDataChannel, directory, {
    onFile() {},
    onProgress() {},
    onComplete(fileCount) {
      completedFiles = fileCount;
    },
    onError(message) {
      assert.fail(message);
    },
  });
  const sender = new SenderTransfer(senderChannel as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });

  await sender.send([
    photo("IMG_0001.jpg", [1, 2, 3]),
    photo("IMG_0002.jpg", [4, 5, 6, 7]),
  ]);

  assert.equal(completedFiles, 2);
  assert.deepEqual([...directory.files.get("IMG_0001.jpg") ?? []], [1, 2, 3]);
  assert.deepEqual([...directory.files.get("IMG_0002.jpg") ?? []], [4, 5, 6, 7]);
});

test("uses three bounded lanes and preserves every photo byte", async () => {
  const [senderControl, receiverControl] = channelPair("toss");
  const [senderLaneOne, receiverLaneOne] = channelPair("toss-1");
  const [senderLaneTwo, receiverLaneTwo] = channelPair("toss-2");
  const directory = new MemoryDirectory();
  let completedFiles = 0;
  const receiver = new ReceiverTransfer(
    receiverControl as unknown as RTCDataChannel,
    directory,
    {
      onFile() {},
      onProgress() {},
      onComplete(fileCount) {
        completedFiles = fileCount;
      },
      onError(message) {
        assert.fail(message);
      },
    },
  );
  receiver.addChannel(receiverLaneOne as unknown as RTCDataChannel);
  receiver.addChannel(receiverLaneTwo as unknown as RTCDataChannel);
  const sender = new SenderTransfer(senderControl as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });
  sender.addChannel(senderLaneOne as unknown as RTCDataChannel);
  sender.addChannel(senderLaneTwo as unknown as RTCDataChannel);

  const files = [
    photo("IMG_0001.jpg", [1, 2, 3]),
    photo("IMG_0002.jpg", [4, 5, 6, 7]),
    photo("IMG_0003.jpg", [8, 9]),
    photo("IMG_0004.jpg", [10, 11, 12]),
    photo("IMG_0005.jpg", [13]),
    photo("IMG_0006.jpg", [14, 15, 16, 17]),
  ];
  await sender.send(files);

  assert.equal(completedFiles, files.length);
  assert.ok(senderControl.binaryMessages > 0);
  assert.ok(senderLaneOne.binaryMessages > 0);
  assert.ok(senderLaneTwo.binaryMessages > 0);
  for (const file of files) {
    assert.deepEqual(directory.files.get(file.name), new Uint8Array(await file.arrayBuffer()));
  }
});

test("chunks a large photo, applies backpressure, and preserves every byte", async () => {
  const [senderChannel, receiverChannel] = channelPair();
  const directory = new MemoryDirectory();
  new ReceiverTransfer(receiverChannel as unknown as RTCDataChannel, directory, {
    onFile() {},
    onProgress() {},
    onComplete() {},
    onError(message) {
      assert.fail(message);
    },
  });
  const sender = new SenderTransfer(senderChannel as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });
  const source = new Uint8Array(5 * 1024 * 1024 + 17);
  for (let index = 0; index < source.length; index += 1) {
    source[index] = index % 251;
  }

  await sender.send([photoBytes("IMG_LARGE.jpg", source)]);

  const received = directory.files.get("IMG_LARGE.jpg");
  assert.ok(received);
  assert.equal(senderChannel.binaryMessages, 81);
  assert.equal(senderChannel.drainEvents, 1);
  assert.deepEqual(received, source);
});

test("does not overwrite an existing photo", async () => {
  const [senderChannel, receiverChannel] = channelPair();
  const directory = new MemoryDirectory();
  directory.files.set("IMG_0001.jpg", new Uint8Array([9, 9]));
  new ReceiverTransfer(receiverChannel as unknown as RTCDataChannel, directory, {
    onFile() {},
    onProgress() {},
    onComplete() {},
    onError() {},
  });
  const sender = new SenderTransfer(senderChannel as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });

  await assert.rejects(
    sender.send([photo("IMG_0001.jpg", [1, 2, 3])]),
    /同名照片已存在/,
  );
  assert.deepEqual([...directory.files.get("IMG_0001.jpg") ?? []], [9, 9]);
});

test("rejects duplicate names across parallel lanes and removes partial files", async () => {
  const [senderControl, receiverControl] = channelPair("toss");
  const [senderLaneOne, receiverLaneOne] = channelPair("toss-1");
  const directory = new MemoryDirectory();
  const receiver = new ReceiverTransfer(
    receiverControl as unknown as RTCDataChannel,
    directory,
    { onFile() {}, onProgress() {}, onComplete() {}, onError() {} },
  );
  receiver.addChannel(receiverLaneOne as unknown as RTCDataChannel);
  const sender = new SenderTransfer(senderControl as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });
  sender.addChannel(senderLaneOne as unknown as RTCDataChannel);

  await assert.rejects(
    sender.send([
      photo("IMG_SAME.jpg", [1, 2, 3]),
      photo("IMG_SAME.jpg", [4, 5, 6]),
    ]),
    /同名照片已存在/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(directory.files.has("IMG_SAME.jpg"), false);
});

test("stops every lane and removes partial files when one data lane closes", async () => {
  const [senderControl, receiverControl] = channelPair("toss");
  const [senderLaneOne, receiverLaneOne] = channelPair("toss-1");
  const directory = new MemoryDirectory();
  const receiver = new ReceiverTransfer(
    receiverControl as unknown as RTCDataChannel,
    directory,
    { onFile() {}, onProgress() {}, onComplete() {}, onError() {} },
  );
  receiver.addChannel(receiverLaneOne as unknown as RTCDataChannel);
  const sender = new SenderTransfer(senderControl as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });
  sender.addChannel(senderLaneOne as unknown as RTCDataChannel);
  senderLaneOne.closeAfterBinary = 1;

  await assert.rejects(
    sender.send([
      photo("IMG_CONTROL.jpg", [1, 2, 3]),
      photo("IMG_CLOSED.jpg", [4, 5, 6]),
    ]),
    /传输连接已断开/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(directory.files.has("IMG_CONTROL.jpg"), false);
  assert.equal(directory.files.has("IMG_CLOSED.jpg"), false);
});

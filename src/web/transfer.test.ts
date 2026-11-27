import assert from "node:assert/strict";
import test from "node:test";
import { DownloadDirectory, type SavedDownload } from "./mobile-sink.js";
import {
  ReceiverTransfer,
  type DirectoryHandleLike,
  type WritableFileLike,
} from "./receiver-transfer.js";
import { SenderTransfer } from "./sender-transfer.js";
import { encodeChunk, REVERSE_CHANNEL_LABEL } from "./transfer-protocol.js";

class FakeDataChannel extends EventTarget {
  readonly label: string;
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryMessages = 0;
  drainEvents = 0;
  closeAfterBinary: number | undefined;
  stallBackpressure = false;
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
      if (!this.stallBackpressure && this.bufferedAmount > 4 * 1024 * 1024 && !this.#drainScheduled) {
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
  readonly name = "Toss Test";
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

function makeFile(name: string, bytes: number[], type = "image/jpeg"): File {
  return fileBytes(name, new Uint8Array(bytes), type);
}

function fileBytes(name: string, bytes: Uint8Array, type = "application/octet-stream"): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type });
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

test("transfers multiple arbitrary files in order and confirms exact bytes", async () => {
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
    makeFile("IMG_0001.jpg", [1, 2, 3], "image/jpeg"),
    makeFile("notes.pdf", [4, 5, 6, 7], "application/pdf"),
  ]);

  assert.equal(completedFiles, 2);
  assert.deepEqual([...directory.files.get("IMG_0001.jpg") ?? []], [1, 2, 3]);
  assert.deepEqual([...directory.files.get("notes.pdf") ?? []], [4, 5, 6, 7]);
});

test("uses three bounded lanes and preserves every byte", async () => {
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
    makeFile("IMG_0001.jpg", [1, 2, 3]),
    makeFile("IMG_0002.jpg", [4, 5, 6, 7]),
    makeFile("IMG_0003.jpg", [8, 9]),
    makeFile("IMG_0004.jpg", [10, 11, 12]),
    makeFile("IMG_0005.jpg", [13]),
    makeFile("IMG_0006.jpg", [14, 15, 16, 17]),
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

test("chunks a large file, applies sender and receiver ack backpressure, and preserves every byte", async () => {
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

  await sender.send([fileBytes("IMG_LARGE.jpg", source, "image/jpeg")]);

  const received = directory.files.get("IMG_LARGE.jpg");
  assert.ok(received);
  assert.equal(senderChannel.binaryMessages, 81);
  assert.equal(senderChannel.drainEvents, 1);
  assert.deepEqual(received, source);
});

test("preflight rejects existing or duplicate file names before writing any file", async () => {
  const [senderChannel, receiverChannel] = channelPair();
  const directory = new MemoryDirectory();
  directory.files.set("IMG_0002.jpg", new Uint8Array([9, 9]));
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
    sender.send([
      makeFile("IMG_0001.jpg", [1, 2, 3]),
      makeFile("IMG_0002.jpg", [4, 5, 6]),
    ]),
    /同名文件已存在/,
  );
  assert.equal(directory.files.has("IMG_0001.jpg"), false);
  assert.deepEqual([...directory.files.get("IMG_0002.jpg") ?? []], [9, 9]);

  await assert.rejects(
    sender.send([
      makeFile("IMG_DUP.jpg", [1, 2, 3]),
      makeFile("IMG_DUP.jpg", [4, 5, 6]),
    ]),
    /同名文件已存在/,
  );
  assert.equal(directory.files.has("IMG_DUP.jpg"), false);
});

test("packs multi-file batch into a single Store ZIP in default desktop Downloads mode", async () => {
  const [senderControl, receiverControl] = channelPair("toss");
  const [senderLaneOne, receiverLaneOne] = channelPair("toss-1");
  const saved: SavedDownload[] = [];
  const downloads: string[] = [];
  const desktopDownloads = new DownloadDirectory({
    batchZip: true,
    archiveName: () => "toss-test.zip",
    onSaved: (item) => saved.push(item),
    getOpfsRoot: async () => undefined,
    triggerAnchor: (_url, name) => downloads.push(name),
  });

  const receiver = new ReceiverTransfer(
    receiverControl as unknown as RTCDataChannel,
    () => desktopDownloads,
    {
      onFile() {},
      onProgress() {},
      onComplete() {},
      onError(message) {
        assert.fail(message);
      },
    },
  );
  receiver.addChannel(receiverLaneOne as unknown as RTCDataChannel);
  const sender = new SenderTransfer(senderControl as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });
  sender.addChannel(senderLaneOne as unknown as RTCDataChannel);

  await sender.send([makeFile("solo.jpg", [7, 8, 9])]);
  assert.deepEqual(downloads, ["solo.jpg"]);

  await sender.send([
    makeFile("photo-1.jpg", [1, 2, 3]),
    makeFile("doc-2.pdf", [4, 5, 6, 7], "application/pdf"),
  ]);
  assert.deepEqual(downloads, ["solo.jpg", "toss-test.zip"]);
  assert.equal(saved.length, 2);
  assert.ok((saved[1]?.size ?? 0) > 7);
  desktopDownloads.disposeAll();
});

test("aborts stalled backpressure waiter immediately when another lane fails", async () => {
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

  // Force lane 0 to stay stuck above HIGH_WATER_MARK without draining while lane 1 closes.
  senderControl.stallBackpressure = true;
  senderLaneOne.closeAfterBinary = 1;

  const big = new Uint8Array(5 * 1024 * 1024);
  await assert.rejects(
    sender.send([
      fileBytes("BIG_STALLED.bin", big),
      makeFile("SMALL_CLOSES.jpg", [4, 5, 6]),
    ]),
    /传输连接已断开/,
  );
  assert.equal(sender.sending, false);
});

test("ignores stale in-flight chunks from a cancelled batch so the next batch stays intact", async () => {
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

  // Batch 1 starts and then gets aborted via lane 1 closure on another lane?
  // Simulate batch 1 failure on lane 0 via duplicate after seq 1 starts, or inject stale seq 1 frame before batch 2.
  await sender.send([makeFile("FIRST.jpg", [1, 2, 3])]);
  // Force a failed batch 2 (triggers #abortedMaxSeq update) via batch-cancel after seq 1.
  directory.files.set("EXISTS.jpg", new Uint8Array([9]));
  await assert.rejects(sender.send([makeFile("EXISTS.jpg", [1])]), /同名文件已存在/);

  // Inject a stale chunk carrying old seq=1 on lane 1 right before batch 3 runs.
  receiverLaneOne.dispatchEvent(
    new MessageEvent("message", { data: encodeChunk(1, new Uint8Array([99, 99, 99]).buffer) }),
  );

  await sender.send([
    makeFile("CLEAN_A.jpg", [10, 11]),
    makeFile("CLEAN_B.jpg", [20, 21, 22]),
  ]);

  assert.deepEqual([...directory.files.get("CLEAN_A.jpg") ?? []], [10, 11]);
  assert.deepEqual([...directory.files.get("CLEAN_B.jpg") ?? []], [20, 21, 22]);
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
      makeFile("IMG_CONTROL.jpg", [1, 2, 3]),
      makeFile("IMG_CLOSED.jpg", [4, 5, 6]),
    ]),
    /传输连接已断开/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(directory.files.has("IMG_CONTROL.jpg"), false);
  assert.equal(directory.files.has("IMG_CLOSED.jpg"), false);
});

test("supports simultaneous bidirectional transfer using dedicated reverse channel", async () => {
  const [phoneToMacControl, macReceiveControl] = channelPair("toss");
  const [macToPhoneChannel, phoneReceiveChannel] = channelPair(REVERSE_CHANNEL_LABEL);
  const macDirectory = new MemoryDirectory();
  const mobileSaved: SavedDownload[] = [];
  const mobileDirectory = new DownloadDirectory({
    onSaved: (item) => mobileSaved.push(item),
    getOpfsRoot: async () => undefined,
    triggerAnchor() {},
  });

  new ReceiverTransfer(macReceiveControl as unknown as RTCDataChannel, macDirectory, {
    onFile() {},
    onProgress() {},
    onComplete() {},
    onError(message) {
      assert.fail(message);
    },
  });
  new ReceiverTransfer(phoneReceiveChannel as unknown as RTCDataChannel, mobileDirectory, {
    onFile() {},
    onProgress() {},
    onComplete() {},
    onError(message) {
      assert.fail(message);
    },
  });

  const phoneSender = new SenderTransfer(phoneToMacControl as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });
  const macSender = new SenderTransfer(macToPhoneChannel as unknown as RTCDataChannel, {
    onFile() {},
    onProgress() {},
  });

  await Promise.all([
    phoneSender.send([makeFile("from-phone.jpg", [1, 2, 3, 4])]),
    macSender.send([makeFile("from-mac.pdf", [5, 6, 7], "application/pdf")]),
  ]);

  assert.deepEqual([...macDirectory.files.get("from-phone.jpg") ?? []], [1, 2, 3, 4]);
  assert.equal(mobileSaved.length, 1);
  assert.equal(mobileSaved[0]?.name, "from-mac.pdf");
  assert.equal(mobileSaved[0]?.size, 3);
  mobileDirectory.disposeAll();
});

test("fails immediately if a file is truncated while being read", async () => {
  const [senderChannel, receiverChannel] = channelPair();
  const directory = new MemoryDirectory();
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

  const truncatedFile = {
    name: "vanished.bin",
    size: 100,
    type: "application/octet-stream",
    lastModified: 1,
    slice() {
      return new Blob([new Uint8Array([1, 2, 3])]);
    },
  } as unknown as File;

  await assert.rejects(
    sender.send([truncatedFile]),
    /读取失败/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(directory.files.has("vanished.bin"), false);
});

import {
  parseControl,
  sendControl,
  transferLane,
  type TransferMessage,
} from "./transfer-protocol.js";

const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER_MARK = 4 * 1024 * 1024;
const LOW_WATER_MARK = 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 60_000;

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface SenderCallbacks {
  onFile(name: string, index: number, total: number): void;
  onProgress(sentBytes: number, totalBytes: number): void;
}

interface Waiter {
  readonly resolve: (message: TransferMessage) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class SenderTransfer {
  readonly #controlChannel: RTCDataChannel;
  readonly #channels = new Map<number, RTCDataChannel>();
  readonly #callbacks: SenderCallbacks;
  readonly #waiters = new Map<string, Waiter>();
  #sending = false;
  #stopError: Error | undefined;

  constructor(channel: RTCDataChannel, callbacks: SenderCallbacks) {
    this.#controlChannel = channel;
    this.#callbacks = callbacks;
    this.#attachChannel(channel, 0);
    channel.addEventListener("message", (event) => this.#handleMessage(event.data));
  }

  addChannel(channel: RTCDataChannel): void {
    const lane = transferLane(channel.label);
    if (lane === undefined || lane === 0 || channel.readyState !== "open" || this.#sending) {
      return;
    }
    this.#attachChannel(channel, lane);
  }

  async send(files: File[]): Promise<void> {
    if (this.#sending) {
      throw new Error("照片正在传输");
    }
    if (files.length === 0) {
      return;
    }
    if (this.#controlChannel.readyState !== "open") {
      throw new Error("传输连接已断开");
    }

    const lanes = [...this.#channels.entries()]
      .filter(([, channel]) => channel.readyState === "open")
      .sort(([left], [right]) => left - right)
      .slice(0, 3);
    if (lanes[0]?.[0] !== 0) {
      throw new Error("传输连接已断开");
    }

    this.#sending = true;
    this.#stopError = undefined;
    const batchId = randomId();
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    let sentBytes = 0;
    let nextFile = 0;
    let workers: Promise<void>[] = [];

    try {
      sendControl(this.#controlChannel, {
        type: "batch-start",
        batchId,
        fileCount: files.length,
        totalBytes,
      });

      workers = lanes.slice(0, files.length).map(([lane, channel]) => (async () => {
        while (true) {
          this.#throwIfStopped();
          const index = nextFile;
          nextFile += 1;
          const file = files[index];
          if (!file) {
            return;
          }
          await this.#sendFile(file, index, files.length, batchId, lane, channel, (bytes) => {
            sentBytes += bytes;
            this.#callbacks.onProgress(sentBytes, totalBytes);
          });
        }
      })());
      await Promise.all(workers);

      const batchCompleted = this.#waitFor("batch-complete", batchId);
      sendControl(this.#controlChannel, { type: "batch-end", batchId });
      const response = await batchCompleted;
      if (response.type !== "batch-complete" || response.bytes !== totalBytes) {
        throw new Error("传输完整性检查失败");
      }
    } catch (caught) {
      const error = this.#stopError ?? (caught as Error);
      this.#stop(error);
      try {
        sendControl(this.#controlChannel, {
          type: "batch-cancel",
          batchId,
          message: error.message,
        });
      } catch {
        // The receiver will clean partial files when the connection closes.
      }
      await Promise.allSettled(workers);
      throw error;
    } finally {
      this.#sending = false;
      this.#stopError = undefined;
    }
  }

  async #sendFile(
    file: File,
    index: number,
    total: number,
    batchId: string,
    lane: number,
    channel: RTCDataChannel,
    onChunk: (bytes: number) => void,
  ): Promise<void> {
    const fileId = randomId();
    this.#callbacks.onFile(file.name, index + 1, total);

    const ready = this.#waitFor("file-ready", fileId);
    sendControl(this.#controlChannel, {
      type: "file-start",
      batchId,
      fileId,
      name: file.name,
      size: file.size,
      mime: file.type,
      lastModified: file.lastModified,
      lane,
    });
    await ready;

    for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
      this.#throwIfStopped();
      await this.#waitForCapacity(channel);
      const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
      this.#throwIfStopped();
      channel.send(buffer);
      onChunk(buffer.byteLength);
    }

    this.#throwIfStopped();
    const completed = this.#waitFor("file-complete", fileId);
    sendControl(this.#controlChannel, { type: "file-end", fileId });
    const response = await completed;
    if (response.type !== "file-complete" || response.bytes !== file.size) {
      throw new Error(`${file.name} 完整性检查失败`);
    }
  }

  #attachChannel(channel: RTCDataChannel, lane: number): void {
    this.#channels.set(lane, channel);
    const stopIfSending = () => {
      if (this.#channels.get(lane) === channel) {
        this.#channels.delete(lane);
      }
      if (this.#sending) {
        this.#stop(new Error("传输连接已断开"));
      }
    };
    channel.addEventListener("close", stopIfSending);
    channel.addEventListener("error", stopIfSending);
  }

  #waitFor(type: TransferMessage["type"], id: string): Promise<TransferMessage> {
    if (this.#stopError) {
      return Promise.reject(this.#stopError);
    }
    const key = `${type}:${id}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(key);
        const error = new Error("电脑写入超时");
        reject(error);
        this.#stop(error);
      }, RESPONSE_TIMEOUT_MS);
      this.#waiters.set(key, { resolve, reject, timer });
    });
  }

  #handleMessage(value: unknown): void {
    const message = parseControl(value);
    if (!message) {
      return;
    }
    if (message.type === "transfer-error") {
      const prefix = message.fileName ? `${message.fileName}：` : "";
      this.#stop(new Error(`${prefix}${message.message}`));
      return;
    }

    let key: string | undefined;
    if (message.type === "file-ready" || message.type === "file-complete") {
      key = `${message.type}:${message.fileId}`;
    } else if (message.type === "batch-complete") {
      key = `${message.type}:${message.batchId}`;
    }
    if (!key) {
      return;
    }

    const waiter = this.#waiters.get(key);
    if (!waiter) {
      return;
    }
    clearTimeout(waiter.timer);
    this.#waiters.delete(key);
    waiter.resolve(message);
  }

  #stop(error: Error): void {
    this.#stopError ??= error;
    this.#rejectAll(this.#stopError);
  }

  #throwIfStopped(): void {
    if (this.#stopError) {
      throw this.#stopError;
    }
  }

  #rejectAll(error: Error): void {
    for (const waiter of this.#waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.#waiters.clear();
  }

  async #waitForCapacity(channel: RTCDataChannel): Promise<void> {
    this.#throwIfStopped();
    if (channel.readyState !== "open") {
      throw new Error("传输连接已断开");
    }
    if (channel.bufferedAmount <= HIGH_WATER_MARK) {
      return;
    }

    channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
    await new Promise<void>((resolve, reject) => {
      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("传输连接已断开"));
      };
      const cleanup = () => {
        channel.removeEventListener("bufferedamountlow", onLow);
        channel.removeEventListener("close", onClose);
      };
      channel.addEventListener("bufferedamountlow", onLow, { once: true });
      channel.addEventListener("close", onClose, { once: true });
    });
    this.#throwIfStopped();
  }
}

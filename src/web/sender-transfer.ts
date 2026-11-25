import {
  encodeChunk,
  parseControl,
  sendControl,
  transferLane,
  type TransferMessage,
} from "./transfer-protocol.js";

const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER_MARK = 4 * 1024 * 1024;
const LOW_WATER_MARK = 1024 * 1024;
const MAX_IN_FLIGHT_BYTES = 4 * 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 60_000;
const DIRECTORY_WAIT_TIMEOUT_MS = 180_000;

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface SenderCallbacks {
  onFile(name: string, index: number, total: number): void;
  onProgress(sentBytes: number, totalBytes: number): void;
  onWaiting?(message: string): void;
}

interface Waiter {
  readonly resolve: (message: TransferMessage) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SenderTransfer {
  readonly #controlChannel: RTCDataChannel;
  readonly #channels = new Map<number, RTCDataChannel>();
  readonly #callbacks: SenderCallbacks;
  readonly #waiters = new Map<string, Waiter>();
  readonly #ackedBytes = new Map<string, number>();
  readonly #ackListeners = new Map<string, () => void>();
  #sending = false;
  #seq = 0;
  #stopError: Error | undefined;
  #abortController: AbortController | undefined;

  constructor(channel: RTCDataChannel, callbacks: SenderCallbacks) {
    this.#controlChannel = channel;
    this.#callbacks = callbacks;
    this.#attachChannel(channel, 0);
    channel.addEventListener("message", (event) => this.#handleMessage(event.data));
  }

  get sending(): boolean {
    return this.#sending;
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
      throw new Error("文件正在传输");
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
    this.#abortController = new AbortController();
    const batchId = randomId();
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    let sentBytes = 0;
    let nextFile = 0;
    let workers: Promise<void>[] = [];

    try {
      const batchReady = this.#waitFor("batch-ready", batchId);
      sendControl(this.#controlChannel, {
        type: "batch-start",
        batchId,
        fileCount: files.length,
        totalBytes,
        fileNames: files.map((file) => file.name),
      });
      await batchReady;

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
      this.#abortController = undefined;
      this.#ackedBytes.clear();
      this.#ackListeners.clear();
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
    const seq = ++this.#seq;
    this.#callbacks.onFile(file.name, index + 1, total);

    const ready = this.#waitFor("file-ready", fileId);
    sendControl(this.#controlChannel, {
      type: "file-start",
      batchId,
      fileId,
      seq,
      name: file.name,
      size: file.size,
      mime: file.type,
      lastModified: file.lastModified,
      lane,
    });
    await ready;

    this.#ackedBytes.set(fileId, 0);
    let fileSent = 0;

    try {
      for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
        this.#throwIfStopped();
        await this.#waitForCapacity(channel);
        await this.#waitForAckWindow(fileId, fileSent);
        const expectedChunk = Math.min(CHUNK_SIZE, file.size - offset);
        const buffer = await file.slice(offset, offset + expectedChunk).arrayBuffer();
        if (buffer.byteLength !== expectedChunk) {
          throw new Error(`${file.name} 读取失败，文件可能已被修改或移除`);
        }
        this.#throwIfStopped();
        if (channel.readyState !== "open") {
          throw new Error("传输连接已断开");
        }
        channel.send(encodeChunk(seq, buffer));
        fileSent += buffer.byteLength;
        onChunk(buffer.byteLength);
      }

      this.#throwIfStopped();
      const completed = this.#waitFor("file-complete", fileId);
      sendControl(this.#controlChannel, { type: "file-end", fileId });
      const response = await completed;
      if (response.type !== "file-complete" || response.bytes !== file.size) {
        throw new Error(`${file.name} 完整性检查失败`);
      }
    } finally {
      this.#ackedBytes.delete(fileId);
      this.#ackListeners.delete(fileId);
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

  #waitFor(
    type: TransferMessage["type"],
    id: string,
    timeoutMs: number = RESPONSE_TIMEOUT_MS,
  ): Promise<TransferMessage> {
    if (this.#stopError) {
      return Promise.reject(this.#stopError);
    }
    const key = `${type}:${id}`;
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#waiters.delete(key);
          const error = new Error("对方响应超时");
          reject(error);
          this.#stop(error);
        }, timeoutMs),
      };
      this.#waiters.set(key, waiter);
    });
  }

  #extendWaiter(type: TransferMessage["type"], id: string, timeoutMs: number): void {
    const key = `${type}:${id}`;
    const waiter = this.#waiters.get(key);
    if (!waiter) {
      return;
    }
    clearTimeout(waiter.timer);
    waiter.timer = setTimeout(() => {
      this.#waiters.delete(key);
      const error = new Error("对方响应超时");
      waiter.reject(error);
      this.#stop(error);
    }, timeoutMs);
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
    if (message.type === "batch-waiting") {
      this.#extendWaiter("batch-ready", message.batchId, DIRECTORY_WAIT_TIMEOUT_MS);
      this.#callbacks.onWaiting?.(message.message);
      return;
    }
    if (message.type === "file-ack") {
      const current = this.#ackedBytes.get(message.fileId);
      if (current !== undefined && message.bytes > current) {
        this.#ackedBytes.set(message.fileId, message.bytes);
        this.#ackListeners.get(message.fileId)?.();
      }
      return;
    }

    let key: string | undefined;
    if (message.type === "file-ready" || message.type === "file-complete") {
      key = `${message.type}:${message.fileId}`;
    } else if (message.type === "batch-ready" || message.type === "batch-complete") {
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
    this.#abortController?.abort(this.#stopError);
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

    const signal = this.#abortController?.signal;
    channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(this.#stopError ?? new Error("传输已中止"));
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        const error = new Error("传输通道发送超时");
        this.#stop(error);
        reject(error);
      }, RESPONSE_TIMEOUT_MS);
      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("传输连接已断开"));
      };
      const onAbort = () => {
        cleanup();
        reject(this.#stopError ?? new Error("传输已中止"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        channel.removeEventListener("bufferedamountlow", onLow);
        channel.removeEventListener("close", onClose);
        channel.removeEventListener("error", onClose);
        signal?.removeEventListener("abort", onAbort);
      };
      channel.addEventListener("bufferedamountlow", onLow, { once: true });
      channel.addEventListener("close", onClose, { once: true });
      channel.addEventListener("error", onClose, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    this.#throwIfStopped();
  }

  async #waitForAckWindow(fileId: string, fileSent: number): Promise<void> {
    this.#throwIfStopped();
    if (fileSent - (this.#ackedBytes.get(fileId) ?? 0) < MAX_IN_FLIGHT_BYTES) {
      return;
    }

    const signal = this.#abortController?.signal;
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(this.#stopError ?? new Error("传输已中止"));
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        const error = new Error("对方写入超时");
        this.#stop(error);
        reject(error);
      }, RESPONSE_TIMEOUT_MS);
      const check = () => {
        if (fileSent - (this.#ackedBytes.get(fileId) ?? 0) < MAX_IN_FLIGHT_BYTES) {
          cleanup();
          resolve();
        }
      };
      const onAbort = () => {
        cleanup();
        reject(this.#stopError ?? new Error("传输已中止"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        if (this.#ackListeners.get(fileId) === check) {
          this.#ackListeners.delete(fileId);
        }
        signal?.removeEventListener("abort", onAbort);
      };
      this.#ackListeners.set(fileId, check);
      signal?.addEventListener("abort", onAbort, { once: true });
      check();
    });
    this.#throwIfStopped();
  }
}

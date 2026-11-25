import {
  decodeChunk,
  parseControl,
  sendControl,
  transferLane,
  type TransferMessage,
} from "./transfer-protocol.js";

const ACK_INTERVAL_BYTES = 1024 * 1024;

export interface WritableFileLike {
  write(data: BufferSource): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface FileHandleLike {
  createWritable(): Promise<WritableFileLike>;
}

export interface DirectoryHandleLike {
  readonly name?: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

export interface LazyDirectorySource {
  readonly ready: boolean;
  resolve(
    batch: { fileCount: number; totalBytes: number },
    signal: AbortSignal,
  ): Promise<DirectoryHandleLike>;
}

export type DirectorySource = DirectoryHandleLike | LazyDirectorySource;

export interface ReceiverCallbacks {
  onFile(name: string, index: number, total: number): void;
  onProgress(receivedBytes: number, totalBytes: number): void;
  onComplete(fileCount: number, totalBytes: number): void;
  onError(message: string): void;
}

interface ActiveBatch {
  id: string;
  directory: DirectoryHandleLike;
  fileCount: number;
  totalBytes: number;
  startedFiles: number;
  completedFiles: number;
  receivedBytes: number;
}

interface ActiveFile {
  id: string;
  seq: number;
  name: string;
  lane: number;
  expectedBytes: number;
  receivedBytes: number;
  unackedBytes: number;
  writable: WritableFileLike;
  endReceived: boolean;
  finalizing?: Promise<void>;
}

function isLazyDirectorySource(source: DirectorySource): source is LazyDirectorySource {
  return typeof (source as LazyDirectorySource).resolve === "function";
}

function validNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

export function isSafeFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !/[\\/\0]/.test(name)
  );
}

export class ReceiverTransfer {
  readonly #controlChannel: RTCDataChannel;
  readonly #channels = new Map<number, RTCDataChannel>();
  readonly #directorySource: DirectorySource;
  readonly #callbacks: ReceiverCallbacks;
  readonly #filesByLane = new Map<number, ActiveFile>();
  readonly #filesById = new Map<string, ActiveFile>();
  readonly #activeNames = new Set<string>();
  readonly #laneQueues = new Map<number, Promise<void>>();
  #batch: ActiveBatch | undefined;
  #failed = false;
  #highestSeq = 0;
  #abortedMaxSeq = 0;
  #waitingAbort: AbortController | undefined;
  #controlQueue = Promise.resolve();

  constructor(
    channel: RTCDataChannel,
    directorySource: DirectorySource,
    callbacks: ReceiverCallbacks,
  ) {
    this.#controlChannel = channel;
    this.#directorySource = directorySource;
    this.#callbacks = callbacks;
    this.#channels.set(0, channel);

    channel.addEventListener("message", (event) => {
      if (this.#waitingAbort) {
        const parsed = parseControl(event.data);
        if (parsed?.type === "batch-cancel") {
          this.#waitingAbort.abort(new Error(parsed.message || "发送端已取消"));
        }
      }
      this.#controlQueue = this.#controlQueue
        .then(() => this.#handleControlChannelMessage(event.data))
        .catch((error) => this.#fail((error as Error).message));
    });
    channel.addEventListener("close", () => this.#channelClosed(0, channel));
    channel.addEventListener("error", () => this.#channelClosed(0, channel));
  }

  get receiving(): boolean {
    return Boolean(this.#batch);
  }

  addChannel(channel: RTCDataChannel): void {
    const lane = transferLane(channel.label);
    if (lane === undefined || lane === 0 || channel.readyState !== "open") {
      return;
    }

    this.#channels.set(lane, channel);
    channel.addEventListener("message", (event) => {
      void this.#enqueueLane(lane, () => this.#handleDataChannelMessage(lane, event.data))
        .catch((error) => this.#fail((error as Error).message));
    });
    channel.addEventListener("close", () => this.#channelClosed(lane, channel));
    channel.addEventListener("error", () => this.#channelClosed(lane, channel));
  }

  async #handleControlChannelMessage(value: unknown): Promise<void> {
    if (value instanceof ArrayBuffer) {
      await this.#writeChunk(0, value);
      return;
    }

    const message = parseControl(value);
    if (!message) {
      throw new Error("收到无效传输消息");
    }

    switch (message.type) {
      case "batch-start":
        await this.#startBatch(message);
        break;
      case "file-start":
        await this.#startFile(message);
        break;
      case "file-end":
        await this.#finishFile(message);
        break;
      case "batch-end":
        await this.#finishBatch(message);
        break;
      case "batch-cancel":
        await this.#cancelBatch(message);
        break;
      case "batch-waiting":
      case "batch-ready":
      case "file-ready":
      case "file-ack":
      case "file-complete":
      case "batch-complete":
      case "transfer-error":
        throw new Error("收到方向错误的传输消息");
    }
  }

  async #handleDataChannelMessage(lane: number, value: unknown): Promise<void> {
    if (!(value instanceof ArrayBuffer)) {
      throw new Error("数据通道收到无效数据");
    }
    await this.#writeChunk(lane, value);
  }

  async #startBatch(message: Extract<TransferMessage, { type: "batch-start" }>): Promise<void> {
    if (
      typeof message.batchId !== "string" ||
      !validNonNegativeInteger(message.fileCount) ||
      message.fileCount === 0 ||
      !validNonNegativeInteger(message.totalBytes)
    ) {
      throw new Error("文件批次信息无效");
    }
    if (this.#batch || this.#filesById.size > 0) {
      throw new Error("上一批文件尚未完成");
    }

    this.#failed = false;

    let directory: DirectoryHandleLike;
    if (isLazyDirectorySource(this.#directorySource)) {
      if (!this.#directorySource.ready) {
        sendControl(this.#controlChannel, {
          type: "batch-waiting",
          batchId: message.batchId,
          message: "等待电脑选择保存位置",
        });
      }
      const abortController = new AbortController();
      this.#waitingAbort = abortController;
      try {
        directory = await this.#directorySource.resolve(
          {
            fileCount: message.fileCount,
            totalBytes: message.totalBytes,
          },
          abortController.signal,
        );
      } finally {
        if (this.#waitingAbort === abortController) {
          this.#waitingAbort = undefined;
        }
      }
    } else {
      directory = this.#directorySource;
    }

    if (this.#failed) {
      return;
    }

    if (message.fileNames !== undefined) {
      if (
        !Array.isArray(message.fileNames) ||
        message.fileNames.length !== message.fileCount
      ) {
        throw new Error("文件清单无效");
      }
      const seen = new Set<string>();
      for (const name of message.fileNames) {
        if (typeof name !== "string" || !isSafeFileName(name)) {
          throw new Error("文件名无效");
        }
        if (seen.has(name) || await this.#fileExists(directory, name)) {
          await this.#fail("同名文件已存在", name);
          return;
        }
        seen.add(name);
      }
    }

    this.#batch = {
      id: message.batchId,
      directory,
      fileCount: message.fileCount,
      totalBytes: message.totalBytes,
      startedFiles: 0,
      completedFiles: 0,
      receivedBytes: 0,
    };
    this.#callbacks.onProgress(0, message.totalBytes);
    sendControl(this.#controlChannel, { type: "batch-ready", batchId: message.batchId });
  }

  async #startFile(message: Extract<TransferMessage, { type: "file-start" }>): Promise<void> {
    if (this.#failed) {
      return;
    }
    if (
      !this.#batch ||
      message.batchId !== this.#batch.id ||
      typeof message.fileId !== "string" ||
      !validNonNegativeInteger(message.seq) ||
      message.seq === 0 ||
      message.seq <= this.#highestSeq ||
      typeof message.name !== "string" ||
      !isSafeFileName(message.name) ||
      !validNonNegativeInteger(message.size) ||
      !validNonNegativeInteger(message.lane) ||
      message.lane > 2
    ) {
      throw new Error("文件信息无效");
    }
    const lane = message.lane;
    if (
      this.#channels.get(lane)?.readyState !== "open" ||
      this.#filesByLane.has(lane) ||
      this.#filesById.has(message.fileId) ||
      this.#batch.startedFiles >= this.#batch.fileCount
    ) {
      throw new Error("传输通道状态无效");
    }
    if (
      this.#activeNames.has(message.name) ||
      await this.#fileExists(this.#batch.directory, message.name)
    ) {
      await this.#fail("同名文件已存在", message.name);
      return;
    }

    let writable: WritableFileLike;
    try {
      const handle = await this.#batch.directory.getFileHandle(message.name, { create: true });
      writable = await handle.createWritable();
    } catch (error) {
      await this.#removePartial(this.#batch.directory, message.name);
      throw error;
    }

    this.#highestSeq = message.seq;
    const file: ActiveFile = {
      id: message.fileId,
      seq: message.seq,
      name: message.name,
      lane,
      expectedBytes: message.size,
      receivedBytes: 0,
      unackedBytes: 0,
      writable,
      endReceived: false,
    };
    this.#filesByLane.set(lane, file);
    this.#filesById.set(file.id, file);
    this.#activeNames.add(file.name);
    this.#batch.startedFiles += 1;
    this.#callbacks.onFile(file.name, this.#batch.startedFiles, this.#batch.fileCount);
    sendControl(this.#controlChannel, { type: "file-ready", fileId: file.id });
  }

  async #writeChunk(lane: number, buffer: ArrayBuffer): Promise<void> {
    const frame = decodeChunk(buffer);
    if (!frame) {
      throw new Error("文件数据格式无效");
    }
    if (frame.seq <= this.#abortedMaxSeq) {
      // Silently drop stale in-flight chunks from a previously cancelled/failed batch.
      return;
    }
    if (this.#failed) {
      return;
    }
    const file = this.#filesByLane.get(lane);
    if (!file || !this.#batch || file.seq !== frame.seq) {
      throw new Error("文件数据缺少开始信息");
    }
    if (file.receivedBytes + frame.payload.byteLength > file.expectedBytes) {
      throw new Error(`${file.name} 数据超出预期大小`);
    }

    await file.writable.write(frame.payload);
    if (this.#failed) {
      return;
    }
    file.receivedBytes += frame.payload.byteLength;
    file.unackedBytes += frame.payload.byteLength;
    this.#batch.receivedBytes += frame.payload.byteLength;
    this.#callbacks.onProgress(this.#batch.receivedBytes, this.#batch.totalBytes);

    if (file.unackedBytes >= ACK_INTERVAL_BYTES && this.#controlChannel.readyState === "open") {
      file.unackedBytes = 0;
      sendControl(this.#controlChannel, {
        type: "file-ack",
        fileId: file.id,
        bytes: file.receivedBytes,
      });
    }

    await this.#tryFinalize(file);
  }

  async #finishFile(message: Extract<TransferMessage, { type: "file-end" }>): Promise<void> {
    if (this.#failed) {
      return;
    }
    const file = this.#filesById.get(message.fileId);
    if (!file || !this.#batch || file.endReceived) {
      throw new Error("文件结束信息无效");
    }

    const finish = async () => {
      if (this.#failed) {
        return;
      }
      file.endReceived = true;
      await this.#tryFinalize(file);
    };
    if (file.lane === 0) {
      await finish();
    } else {
      // Do not block #controlQueue while another lane flushes and closes its file handle.
      void this.#enqueueLane(file.lane, finish)
        .catch((error) => this.#fail((error as Error).message));
    }
  }

  async #tryFinalize(file: ActiveFile): Promise<void> {
    if (!file.endReceived) {
      return;
    }
    if (file.receivedBytes !== file.expectedBytes) {
      if (file.lane === 0) {
        throw new Error(`${file.name} 接收不完整`);
      }
      return;
    }
    if (file.finalizing) {
      await file.finalizing;
      return;
    }

    const directory = this.#batch?.directory;
    file.finalizing = (async () => {
      await file.writable.close();
      if (this.#failed || this.#filesById.get(file.id) !== file) {
        if (directory) {
          await this.#removePartial(directory, file.name);
        }
        return;
      }
      const batch = this.#batch;
      if (!batch) {
        if (directory) {
          await this.#removePartial(directory, file.name);
        }
        return;
      }

      this.#filesByLane.delete(file.lane);
      this.#filesById.delete(file.id);
      this.#activeNames.delete(file.name);
      batch.completedFiles += 1;
      sendControl(this.#controlChannel, {
        type: "file-complete",
        fileId: file.id,
        bytes: file.receivedBytes,
      });
    })();
    await file.finalizing;
  }

  async #finishBatch(message: Extract<TransferMessage, { type: "batch-end" }>): Promise<void> {
    if (this.#failed) {
      return;
    }
    if (!this.#batch || message.batchId !== this.#batch.id || this.#filesById.size > 0) {
      throw new Error("文件批次结束信息无效");
    }
    if (
      this.#batch.startedFiles !== this.#batch.fileCount ||
      this.#batch.completedFiles !== this.#batch.fileCount ||
      this.#batch.receivedBytes !== this.#batch.totalBytes
    ) {
      throw new Error("文件批次接收不完整");
    }

    const batch = this.#batch;
    this.#batch = undefined;
    sendControl(this.#controlChannel, {
      type: "batch-complete",
      batchId: batch.id,
      bytes: batch.receivedBytes,
    });
    this.#callbacks.onComplete(batch.fileCount, batch.receivedBytes);
  }

  async #cancelBatch(message: Extract<TransferMessage, { type: "batch-cancel" }>): Promise<void> {
    if (this.#failed) {
      return;
    }
    if (!this.#batch) {
      return;
    }
    if (
      message.batchId !== this.#batch.id ||
      typeof message.message !== "string"
    ) {
      throw new Error("取消批次信息无效");
    }

    this.#failed = true;
    this.#abortedMaxSeq = Math.max(this.#abortedMaxSeq, this.#highestSeq);
    const directory = this.#batch.directory;
    await this.#abortPartials(directory);
    this.#batch = undefined;
    this.#callbacks.onError(message.message);
  }

  async #fileExists(directory: DirectoryHandleLike, name: string): Promise<boolean> {
    try {
      await directory.getFileHandle(name);
      return true;
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") {
        return false;
      }
      if (error instanceof DOMException && error.name === "TypeMismatchError") {
        return true;
      }
      throw error;
    }
  }

  #enqueueLane(lane: number, task: () => Promise<void>): Promise<void> {
    const previous = this.#laneQueues.get(lane) ?? Promise.resolve();
    const next = previous.then(task);
    this.#laneQueues.set(lane, next.catch(() => {}));
    return next;
  }

  #channelClosed(lane: number, channel: RTCDataChannel): void {
    if (this.#channels.get(lane) !== channel) {
      return;
    }
    this.#channels.delete(lane);
    if (lane === 0 && this.#waitingAbort) {
      this.#waitingAbort.abort(new Error("传输连接已断开"));
    }
    const file = this.#filesByLane.get(lane);
    if (this.#batch && (lane === 0 || file)) {
      void this.#fail("传输连接已断开", file?.name);
    }
  }

  async #fail(message: string, fileName?: string): Promise<void> {
    if (this.#failed) {
      return;
    }
    this.#failed = true;
    this.#abortedMaxSeq = Math.max(this.#abortedMaxSeq, this.#highestSeq);
    const directory = this.#batch?.directory;
    if (directory) {
      await this.#abortPartials(directory);
    }
    this.#batch = undefined;

    if (this.#controlChannel.readyState === "open") {
      sendControl(this.#controlChannel, {
        type: "transfer-error",
        message,
        ...(fileName ? { fileName } : {}),
      });
    }
    this.#callbacks.onError(fileName ? `${fileName}：${message}` : message);
  }

  async #abortPartials(directory: DirectoryHandleLike): Promise<void> {
    const files = [...this.#filesById.values()];
    this.#filesByLane.clear();
    this.#filesById.clear();
    this.#activeNames.clear();
    await Promise.all(files.map(async (file) => {
      try {
        if (file.finalizing) {
          await file.finalizing;
        } else {
          await file.writable.abort("传输未完成");
        }
      } catch {
        // The stream may already be closed after an underlying write failure.
      }
      await this.#removePartial(directory, file.name);
    }));
  }

  async #removePartial(directory: DirectoryHandleLike, name: string): Promise<void> {
    try {
      await directory.removeEntry(name);
    } catch {
      // Keep the original error as the user-facing failure.
    }
  }
}

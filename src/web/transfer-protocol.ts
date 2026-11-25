export type TransferMessage =
  | {
      type: "batch-start";
      batchId: string;
      fileCount: number;
      totalBytes: number;
      fileNames?: string[];
    }
  | { type: "batch-waiting"; batchId: string; message: string }
  | { type: "batch-ready"; batchId: string }
  | {
      type: "file-start";
      batchId: string;
      fileId: string;
      seq: number;
      name: string;
      size: number;
      mime: string;
      lastModified: number;
      lane: number;
    }
  | { type: "file-ready"; fileId: string }
  | { type: "file-ack"; fileId: string; bytes: number }
  | { type: "file-end"; fileId: string }
  | { type: "file-complete"; fileId: string; bytes: number }
  | { type: "batch-end"; batchId: string }
  | { type: "batch-cancel"; batchId: string; message: string }
  | { type: "batch-complete"; batchId: string; bytes: number }
  | { type: "transfer-error"; message: string; fileName?: string };

export const TRANSFER_CHANNEL_LABELS = ["toss", "toss-1", "toss-2"] as const;
export const REVERSE_CHANNEL_LABEL = "toss-reverse" as const;
export const ALL_CHANNEL_LABELS = [...TRANSFER_CHANNEL_LABELS, REVERSE_CHANNEL_LABEL] as const;
export const CHUNK_HEADER_BYTES = 4;

export function transferLane(label: string): number | undefined {
  const lane = TRANSFER_CHANNEL_LABELS.indexOf(
    label as (typeof TRANSFER_CHANNEL_LABELS)[number],
  );
  return lane === -1 ? undefined : lane;
}

export function isReverseChannel(label: string): boolean {
  return label === REVERSE_CHANNEL_LABEL;
}

export function encodeChunk(seq: number, payload: ArrayBuffer): ArrayBuffer {
  const frame = new Uint8Array(CHUNK_HEADER_BYTES + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, seq, false);
  frame.set(new Uint8Array(payload), CHUNK_HEADER_BYTES);
  return frame.buffer;
}

export function decodeChunk(
  buffer: ArrayBuffer,
): { seq: number; payload: Uint8Array<ArrayBuffer> } | undefined {
  if (buffer.byteLength < CHUNK_HEADER_BYTES) {
    return undefined;
  }
  return {
    seq: new DataView(buffer).getUint32(0, false),
    payload: new Uint8Array(buffer, CHUNK_HEADER_BYTES),
  };
}

const MESSAGE_TYPES = new Set([
  "batch-start",
  "batch-waiting",
  "batch-ready",
  "file-start",
  "file-ready",
  "file-ack",
  "file-end",
  "file-complete",
  "batch-end",
  "batch-cancel",
  "batch-complete",
  "transfer-error",
]);

export function sendControl(channel: RTCDataChannel, message: TransferMessage): void {
  if (channel.readyState !== "open") {
    throw new Error("传输连接已断开");
  }
  channel.send(JSON.stringify(message));
}

export function parseControl(value: unknown): TransferMessage | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("type" in parsed) ||
      typeof parsed.type !== "string" ||
      !MESSAGE_TYPES.has(parsed.type)
    ) {
      return undefined;
    }
    return parsed as TransferMessage;
  } catch {
    return undefined;
  }
}

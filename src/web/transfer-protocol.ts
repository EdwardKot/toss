export type TransferMessage =
  | { type: "batch-start"; batchId: string; fileCount: number; totalBytes: number }
  | {
      type: "file-start";
      batchId: string;
      fileId: string;
      name: string;
      size: number;
      mime: string;
      lastModified: number;
      lane: number;
    }
  | { type: "file-ready"; fileId: string }
  | { type: "file-end"; fileId: string }
  | { type: "file-complete"; fileId: string; bytes: number }
  | { type: "batch-end"; batchId: string }
  | { type: "batch-cancel"; batchId: string; message: string }
  | { type: "batch-complete"; batchId: string; bytes: number }
  | { type: "transfer-error"; message: string; fileName?: string };

export const TRANSFER_CHANNEL_LABELS = ["toss", "toss-1", "toss-2"] as const;

export function transferLane(label: string): number | undefined {
  const lane = TRANSFER_CHANNEL_LABELS.indexOf(
    label as (typeof TRANSFER_CHANNEL_LABELS)[number],
  );
  return lane === -1 ? undefined : lane;
}

const MESSAGE_TYPES = new Set([
  "batch-start",
  "file-start",
  "file-ready",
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

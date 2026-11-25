import assert from "node:assert/strict";
import test from "node:test";
import { isSafeFileName } from "./receiver-transfer.js";
import {
  decodeChunk,
  encodeChunk,
  isReverseChannel,
  parseControl,
  REVERSE_CHANNEL_LABEL,
} from "./transfer-protocol.js";

test("accepts valid file names but rejects path traversal", () => {
  assert.equal(isSafeFileName("IMG_20260812_120000.jpg"), true);
  assert.equal(isSafeFileName("quarterly-report.pdf"), true);
  assert.equal(isSafeFileName("../photo.jpg"), false);
  assert.equal(isSafeFileName("folder/photo.jpg"), false);
  assert.equal(isSafeFileName(""), false);
});

test("parses only known control message kinds", () => {
  assert.deepEqual(
    parseControl(JSON.stringify({ type: "file-ready", fileId: "one" })),
    { type: "file-ready", fileId: "one" },
  );
  assert.deepEqual(
    parseControl(JSON.stringify({ type: "batch-waiting", batchId: "b1", message: "等待中" })),
    { type: "batch-waiting", batchId: "b1", message: "等待中" },
  );
  assert.deepEqual(
    parseControl(JSON.stringify({ type: "batch-ready", batchId: "b1" })),
    { type: "batch-ready", batchId: "b1" },
  );
  assert.deepEqual(
    parseControl(JSON.stringify({ type: "file-ack", fileId: "one", bytes: 1024 })),
    { type: "file-ack", fileId: "one", bytes: 1024 },
  );
  assert.equal(parseControl(JSON.stringify({ type: "unknown" })), undefined);
  assert.equal(parseControl(new ArrayBuffer(4)), undefined);
});

test("parses bounded-lane, reverse-channel, and chunk seq framing", () => {
  assert.equal(isReverseChannel(REVERSE_CHANNEL_LABEL), true);
  assert.equal(isReverseChannel("toss"), false);

  const payload = new Uint8Array([10, 20, 30, 40]).buffer;
  const encoded = encodeChunk(42, payload);
  const decoded = decodeChunk(encoded);
  assert.ok(decoded);
  assert.equal(decoded.seq, 42);
  assert.deepEqual([...decoded.payload], [10, 20, 30, 40]);
  assert.equal(decodeChunk(new ArrayBuffer(3)), undefined);

  assert.deepEqual(
    parseControl(JSON.stringify({
      type: "file-start",
      batchId: "batch",
      fileId: "photo",
      seq: 3,
      name: "IMG_0001.jpg",
      size: 3,
      mime: "image/jpeg",
      lastModified: 1,
      lane: 2,
    })),
    {
      type: "file-start",
      batchId: "batch",
      fileId: "photo",
      seq: 3,
      name: "IMG_0001.jpg",
      size: 3,
      mime: "image/jpeg",
      lastModified: 1,
      lane: 2,
    },
  );
  assert.deepEqual(
    parseControl(JSON.stringify({ type: "batch-cancel", batchId: "batch", message: "停止" })),
    { type: "batch-cancel", batchId: "batch", message: "停止" },
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { isSafeFileName } from "./receiver-transfer.js";
import { parseControl } from "./transfer-protocol.js";

test("accepts Android photo names but rejects paths", () => {
  assert.equal(isSafeFileName("IMG_20260812_120000.jpg"), true);
  assert.equal(isSafeFileName("../photo.jpg"), false);
  assert.equal(isSafeFileName("folder/photo.jpg"), false);
  assert.equal(isSafeFileName(""), false);
});

test("parses only known control message kinds", () => {
  assert.deepEqual(
    parseControl(JSON.stringify({ type: "file-ready", fileId: "one" })),
    { type: "file-ready", fileId: "one" },
  );
  assert.equal(parseControl(JSON.stringify({ type: "unknown" })), undefined);
  assert.equal(parseControl(new ArrayBuffer(4)), undefined);
});

test("parses bounded-lane and batch-cancel messages", () => {
  assert.deepEqual(
    parseControl(JSON.stringify({
      type: "file-start",
      batchId: "batch",
      fileId: "photo",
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

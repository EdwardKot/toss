import assert from "node:assert/strict";
import test from "node:test";
import { parseClientSignal } from "./signaling.js";

test("accepts valid offer and candidate messages", () => {
  assert.deepEqual(
    parseClientSignal(JSON.stringify({
      type: "description",
      description: { type: "offer", sdp: "v=0" },
    })),
    { type: "description", description: { type: "offer", sdp: "v=0" } },
  );

  assert.deepEqual(
    parseClientSignal(JSON.stringify({
      type: "candidate",
      candidate: { candidate: "candidate:1", sdpMid: "0" },
    })),
    { type: "candidate", candidate: { candidate: "candidate:1", sdpMid: "0" } },
  );
});

test("rejects malformed or oversized signaling messages", () => {
  assert.equal(parseClientSignal("not json"), undefined);
  assert.equal(parseClientSignal(JSON.stringify({ type: "description" })), undefined);
  assert.equal(
    parseClientSignal(JSON.stringify({
      type: "description",
      description: { type: "offer", sdp: "x".repeat(60_001) },
    })),
    undefined,
  );
});

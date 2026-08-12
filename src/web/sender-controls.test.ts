import assert from "node:assert/strict";
import test from "node:test";
import { canChoosePhotos } from "./sender-controls.js";

test("enables photo selection only for an idle open transfer", () => {
  assert.equal(canChoosePhotos({
    connectionReady: true,
    channelOpen: true,
    transferReady: true,
    sending: false,
  }), true);

  for (const unavailable of [
    { connectionReady: false, channelOpen: true, transferReady: true, sending: false },
    { connectionReady: true, channelOpen: false, transferReady: true, sending: false },
    { connectionReady: true, channelOpen: true, transferReady: false, sending: false },
    { connectionReady: true, channelOpen: true, transferReady: true, sending: true },
  ]) {
    assert.equal(canChoosePhotos(unavailable), false);
  }
});

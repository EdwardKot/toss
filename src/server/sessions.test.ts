import assert from "node:assert/strict";
import test from "node:test";
import { SessionStore, type SocketLike } from "./sessions.js";

class FakeSocket implements SocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  closeCode: number | undefined;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closeCode = code;
    this.readyState = 3;
  }
}

test("pairs one receiver with one sender and requires receiver token", () => {
  let now = 1_000;
  const sessions = new SessionStore({ now: () => now });
  const session = sessions.create();
  const receiver = new FakeSocket();
  const sender = new FakeSocket();

  assert.deepEqual(sessions.attach(session.id, "receiver", receiver), {
    ok: false,
    code: "receiver_unauthorized",
  });
  assert.deepEqual(sessions.attach(session.id, "receiver", receiver, "wrong-token"), {
    ok: false,
    code: "receiver_unauthorized",
  });

  assert.equal(sessions.attach(session.id, "receiver", receiver, session.receiverToken).ok, true);
  const senderResult = sessions.attach(session.id, "sender", sender);
  assert.equal(senderResult.ok, true);
  assert.equal(sessions.peerFor(session.id, "receiver", receiver), sender);
  assert.equal(sessions.peerFor(session.id, "sender", sender), receiver);

  const secondSender = new FakeSocket();
  assert.deepEqual(sessions.attach(session.id, "sender", secondSender), {
    ok: false,
    code: "session_busy",
  });

  now += 1;
  assert.equal(sessions.detach(session.id, "sender", sender), receiver);
});

test("expires an unused session and closes its socket", () => {
  let now = 10_000;
  const sessions = new SessionStore({ now: () => now, waitingTtlMs: 100 });
  const session = sessions.create();
  const receiver = new FakeSocket();
  sessions.attach(session.id, "receiver", receiver, session.receiverToken);

  now += 101;
  sessions.cleanupExpired();

  assert.equal(sessions.has(session.id), false);
  assert.equal(receiver.closeCode, 4001);
});

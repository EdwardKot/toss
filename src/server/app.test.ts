import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { createTossServer } from "./app.js";

function nextMessage(socket: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${type}`));
    }, 2_000);
    const onMessage = (data: WebSocket.RawData) => {
      const value = JSON.parse(data.toString()) as Record<string, unknown>;
      if (value.type !== type) {
        return;
      }
      cleanup();
      resolve(value);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("message", onMessage);
    };
    socket.on("message", onMessage);
  });
}

test("serves the Chinese app, enforces receiver token, and relays signaling between one pair", async () => {
  const app = createTossServer({
    host: "127.0.0.1",
    port: 0,
    iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }],
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  test.after(() => app.close());

  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  const indexResponse = await fetch(origin);
  assert.equal(indexResponse.status, 200);
  assert.match(indexResponse.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(await indexResponse.text(), /选择保存位置/);
  assert.equal((await fetch(`${origin}/transfer.test.js`)).status, 404);
  assert.equal((await fetch(`${origin}/app.js.map`)).status, 404);

  const sessionResponse = await fetch(`${origin}/api/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as {
    sessionId: string;
    receiverToken: string;
    senderUrl: string;
    qrSvg: string;
  };
  assert.match(session.sessionId, /^[A-Za-z0-9_-]{24}$/);
  assert.match(session.receiverToken, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(session.senderUrl, `${origin}/s/${session.sessionId}`);
  assert.equal(session.senderUrl.includes(session.receiverToken), false);
  assert.match(session.qrSvg, /^<svg/);

  const unauthorizedReceiver = new WebSocket(
    `${origin.replace("http", "ws")}/ws?session=${session.sessionId}&role=receiver`,
    { origin },
  );
  const authError = nextMessage(unauthorizedReceiver, "error");
  await once(unauthorizedReceiver, "open");
  assert.equal((await authError).code, "receiver_unauthorized");
  await once(unauthorizedReceiver, "close");

  const receiverUrl = `${origin.replace("http", "ws")}/ws?session=${session.sessionId}&role=receiver&token=${session.receiverToken}`;
  const receiver = new WebSocket(receiverUrl, { origin });
  const receiverReady = nextMessage(receiver, "ready");
  await once(receiver, "open");
  await receiverReady;

  const peerJoined = nextMessage(receiver, "peer-joined");
  const senderUrl = `${origin.replace("http", "ws")}/ws?session=${session.sessionId}&role=sender`;
  const sender = new WebSocket(senderUrl, { origin });
  const senderReady = nextMessage(sender, "ready");
  await once(sender, "open");
  await senderReady;
  await peerJoined;

  const relayedOffer = nextMessage(sender, "description");
  receiver.send(JSON.stringify({
    type: "description",
    description: { type: "offer", sdp: "v=0" },
  }));
  assert.deepEqual(await relayedOffer, {
    type: "description",
    description: { type: "offer", sdp: "v=0" },
  });

  receiver.close();
  sender.close();
  await Promise.all([once(receiver, "close"), once(sender, "close")]);
});

test("blocks spoofed X-Forwarded-Host origin when PUBLIC_BASE_URL is configured", async (context) => {
  const app = createTossServer({
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: new URL("https://toss.example.com/"),
    iceServers: [],
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  context.after(() => app.close());

  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}/api/sessions`;

  const spoofed = await fetch(endpoint, {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "X-Forwarded-Host": "evil.example",
    },
  });
  assert.equal(spoofed.status, 403);

  const localDev = await fetch(endpoint, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${address.port}`,
    },
  });
  assert.equal(localDev.status, 201);
});

test("rate limits public session creation per client", async (context) => {
  const app = createTossServer({
    host: "127.0.0.1",
    port: 0,
    iceServers: [],
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  context.after(() => app.close());

  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}/api/sessions`;
  const allowed = await Promise.all(
    Array.from({ length: 10 }, () => fetch(endpoint, { method: "POST" })),
  );
  assert.deepEqual(allowed.map((response) => response.status), Array(10).fill(201));

  const blocked = await fetch(endpoint, { method: "POST" });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "10");
  assert.deepEqual(await blocked.json(), { error: "rate_limited" });
});

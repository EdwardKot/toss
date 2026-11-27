import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import QRCode from "qrcode";
import WebSocket, { WebSocketServer } from "ws";
import type { TossConfig } from "./config.js";
import { parseClientSignal, type PeerRole } from "./signaling.js";
import { SessionStore } from "./sessions.js";

const WEB_ROOT = new URL("../web/", import.meta.url);
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;
const STATIC_FILES = new Set([
  "/app.js",
  "/directory-store.js",
  "/favicon.svg",
  "/mobile-sink.js",
  "/peer.js",
  "/photo-picker.js",
  "/receiver-transfer.js",
  "/sender-controls.js",
  "/sender-transfer.js",
  "/signaling.js",
  "/store-zip.js",
  "/style.css",
  "/transfer-protocol.js",
]);
const SESSION_RATE_WINDOW_MS = 10_000;
const SESSION_RATE_LIMIT_PER_IP = 10;
const SESSION_RATE_LIMIT_GLOBAL = 120;
const WS_RATE_LIMIT_PER_IP = 30;
const MAX_RATE_KEYS = 2_000;

const ERROR_MESSAGES = {
  session_not_found: "二维码已失效",
  receiver_unauthorized: "接收端身份验证失败",
  receiver_exists: "接收页面已在其他窗口打开",
  receiver_unavailable: "电脑端尚未准备好",
  session_busy: "已有手机连接",
} as const;

interface RunningServer {
  readonly server: ReturnType<typeof createServer>;
  readonly sessions: SessionStore;
  close(): Promise<void>;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",", 1)[0]?.trim();
}

function requestHost(request: IncomingMessage): string | undefined {
  return firstHeader(request.headers["x-forwarded-host"]) ?? firstHeader(request.headers.host);
}

function requestProtocol(request: IncomingMessage): "http" | "https" {
  return firstHeader(request.headers["x-forwarded-proto"]) === "https" ? "https" : "http";
}

function requestBaseUrl(request: IncomingMessage, config: TossConfig): URL {
  if (config.publicBaseUrl) {
    return config.publicBaseUrl;
  }

  const host = requestHost(request);
  if (!host) {
    throw new Error("请求缺少 Host");
  }
  return new URL(`${requestProtocol(request)}://${host}/`);
}

function clientKey(request: IncomingMessage, config: TossConfig): string {
  if (config.publicBaseUrl) {
    const forwarded = firstHeader(request.headers["x-forwarded-for"]);
    if (forwarded) {
      return forwarded;
    }
  }
  return request.socket.remoteAddress ?? "unknown";
}

function createRateLimiter(limitPerKey: number, globalLimit: number, windowMs: number) {
  let windowStartedAt = Date.now();
  let globalCount = 0;
  const counts = new Map<string, number>();

  return (key: string): boolean => {
    const now = Date.now();
    if (now - windowStartedAt >= windowMs) {
      windowStartedAt = now;
      globalCount = 0;
      counts.clear();
    }
    if (globalCount >= globalLimit) {
      return false;
    }
    const current = counts.get(key) ?? 0;
    if (current >= limitPerKey) {
      return false;
    }
    if (!counts.has(key) && counts.size >= MAX_RATE_KEYS) {
      return false;
    }
    counts.set(key, current + 1);
    globalCount += 1;
    return true;
  };
}

function hasAllowedOrigin(request: IncomingMessage, config: TossConfig): boolean {
  const origin = firstHeader(request.headers.origin);
  if (!origin) {
    return true;
  }

  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }

  if (config.publicBaseUrl) {
    return (
      originHost === config.publicBaseUrl.host ||
      originHost === firstHeader(request.headers.host)
    );
  }

  const host = requestHost(request);
  return Boolean(host) && originHost === host;
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.end(body);
}

function sendText(response: ServerResponse, status: number, value: string): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "text/plain; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(value);
}

function mimeType(fileName: string): string {
  switch (extname(fileName)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

async function serveWebFile(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
): Promise<boolean> {
  let fileName: string;
  if (pathname === "/" || /^\/s\/[A-Za-z0-9_-]{20,64}$/.test(pathname)) {
    fileName = "index.html";
  } else if (STATIC_FILES.has(pathname)) {
    fileName = pathname.slice(1);
  } else {
    return false;
  }

  try {
    const body = await readFile(new URL(fileName, WEB_ROOT));
    response.statusCode = 200;
    response.setHeader("Content-Type", mimeType(fileName));
    response.setHeader(
      "Cache-Control",
      fileName === "index.html" ? "no-cache" : "public, max-age=300, must-revalidate",
    );
    response.setHeader("Content-Length", body.byteLength);
    response.end(request.method === "HEAD" ? undefined : body);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function sendSocket(socket: WebSocket, value: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(value));
  }
}

export function createTossServer(config: TossConfig): RunningServer {
  const sessions = new SessionStore();
  const reserveSessionSlot = createRateLimiter(
    SESSION_RATE_LIMIT_PER_IP,
    SESSION_RATE_LIMIT_GLOBAL,
    SESSION_RATE_WINDOW_MS,
  );
  const reserveWsSlot = createRateLimiter(
    WS_RATE_LIMIT_PER_IP,
    SESSION_RATE_LIMIT_GLOBAL * 3,
    SESSION_RATE_WINDOW_MS,
  );

  const server = createServer(async (request, response) => {
    setSecurityHeaders(response);

    try {
      const url = new URL(request.url ?? "/", "http://toss.local");

      if (request.method === "GET" && url.pathname === "/api/health") {
        sendJson(response, 200, { ok: true });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/config") {
        sendJson(response, 200, { iceServers: config.iceServers });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/sessions") {
        if (!hasAllowedOrigin(request, config)) {
          sendJson(response, 403, { error: "origin_not_allowed" });
          return;
        }
        if (!reserveSessionSlot(clientKey(request, config))) {
          response.setHeader("Retry-After", String(SESSION_RATE_WINDOW_MS / 1_000));
          sendJson(response, 429, { error: "rate_limited" });
          return;
        }

        const session = sessions.create();
        const senderUrl = new URL(`/s/${session.id}`, requestBaseUrl(request, config)).href;
        const qrSvg = await QRCode.toString(senderUrl, {
          type: "svg",
          width: 256,
          margin: 1,
          errorCorrectionLevel: "M",
          color: { dark: "#121212ff", light: "#ffffffff" },
        });
        sendJson(response, 201, {
          sessionId: session.id,
          receiverToken: session.receiverToken,
          senderUrl,
          expiresAt: session.expiresAt,
          qrSvg,
        });
        return;
      }

      if ((request.method === "GET" || request.method === "HEAD") &&
          (await serveWebFile(request, response, url.pathname))) {
        return;
      }

      sendText(response, 404, "Not found");
    } catch (error) {
      if ((error as Error).message === "active_session_limit") {
        sendJson(response, 503, { error: "server_busy" });
        return;
      }
      console.error("HTTP request failed", error);
      sendJson(response, 500, { error: "internal_error" });
    }
  });

  const webSockets = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  });
  const missedPongs = new Map<WebSocket, number>();
  const MAX_MISSED_PONGS = 3;

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://toss.local");
    const sessionId = url.searchParams.get("session") ?? "";
    const role = url.searchParams.get("role");
    const token = url.searchParams.get("token") ?? undefined;

    if (
      url.pathname !== "/ws" ||
      !SESSION_ID_PATTERN.test(sessionId) ||
      (role !== "receiver" && role !== "sender") ||
      !hasAllowedOrigin(request, config)
    ) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!reserveWsSlot(clientKey(request, config))) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    webSockets.handleUpgrade(request, socket, head, (webSocket) => {
      const peerRole: PeerRole = role;
      const result = sessions.attach(sessionId, peerRole, webSocket, token);
      if (!result.ok) {
        sendSocket(webSocket, {
          type: "error",
          code: result.code,
          message: ERROR_MESSAGES[result.code],
        });
        webSocket.close(4004, ERROR_MESSAGES[result.code]);
        return;
      }

      missedPongs.set(webSocket, 0);
      sendSocket(webSocket, {
        type: "ready",
        role: peerRole,
        expiresAt: result.expiresAt,
      });

      if (peerRole === "sender" && result.peer) {
        sendSocket(result.peer as WebSocket, { type: "peer-joined" });
      }

      webSocket.on("pong", () => missedPongs.set(webSocket, 0));

      webSocket.on("message", (data, isBinary) => {
        if (isBinary) {
          sendSocket(webSocket, { type: "error", code: "invalid_message", message: "无效消息" });
          return;
        }

        const message = parseClientSignal(data.toString());
        const roleMismatch =
          message?.type === "description" &&
          ((message.description.type === "offer" && peerRole !== "receiver") ||
            (message.description.type === "answer" && peerRole !== "sender"));
        if (!message || roleMismatch) {
          sendSocket(webSocket, { type: "error", code: "invalid_message", message: "无效消息" });
          return;
        }

        const peer = sessions.peerFor(sessionId, peerRole, webSocket);
        if (!peer || peer.readyState !== WebSocket.OPEN) {
          sendSocket(webSocket, {
            type: "error",
            code: "peer_unavailable",
            message: "另一台设备尚未连接",
          });
          return;
        }
        peer.send(JSON.stringify(message));
      });

      webSocket.on("close", () => {
        missedPongs.delete(webSocket);
        const peer = sessions.detach(sessionId, peerRole, webSocket);
        if (peer?.readyState === WebSocket.OPEN) {
          peer.send(JSON.stringify({ type: "peer-left" }));
        }
      });

      webSocket.on("error", (error) => {
        console.warn("WebSocket error", error.message);
      });
    });
  });

  const cleanupTimer = setInterval(() => sessions.cleanupExpired(), 30_000);
  cleanupTimer.unref();

  const heartbeatTimer = setInterval(() => {
    for (const socket of webSockets.clients) {
      const missed = missedPongs.get(socket) ?? 0;
      if (missed >= MAX_MISSED_PONGS) {
        missedPongs.delete(socket);
        socket.terminate();
        continue;
      }
      missedPongs.set(socket, missed + 1);
      socket.ping();
    }
  }, 30_000);
  heartbeatTimer.unref();

  return {
    server,
    sessions,
    async close() {
      clearInterval(cleanupTimer);
      clearInterval(heartbeatTimer);
      for (const socket of webSockets.clients) {
        socket.terminate();
      }
      webSockets.close();
      if (!server.listening) {
        return;
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

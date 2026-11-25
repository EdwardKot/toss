export type PeerRole = "receiver" | "sender";

export type SignalMessage =
  | {
      type: "description";
      description: RTCSessionDescriptionInit;
    }
  | {
      type: "candidate";
      candidate: RTCIceCandidateInit | null;
    };

export type ServerMessage =
  | { type: "ready"; role: PeerRole; expiresAt: number }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | SignalMessage
  | { type: "error"; code: string; message: string };

interface SignalingCallbacks {
  onMessage(message: ServerMessage): void;
  onClose(): void;
  onError(message: string): void;
}

function isServerMessage(value: unknown): value is ServerMessage {
  return typeof value === "object" && value !== null && "type" in value;
}

export class SignalingClient {
  readonly #sessionId: string;
  readonly #role: PeerRole;
  readonly #token: string | undefined;
  readonly #callbacks: SignalingCallbacks;
  #socket?: WebSocket;

  constructor(
    sessionId: string,
    role: PeerRole,
    callbacks: SignalingCallbacks,
    token?: string,
  ) {
    this.#sessionId = sessionId;
    this.#role = role;
    this.#token = token;
    this.#callbacks = callbacks;
  }

  async connect(): Promise<void> {
    const url = new URL("/ws", window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("session", this.#sessionId);
    url.searchParams.set("role", this.#role);
    if (this.#token) {
      url.searchParams.set("token", this.#token);
    }

    await new Promise<void>((resolve, reject) => {
      let ready = false;
      const socket = new WebSocket(url);
      this.#socket = socket;

      socket.addEventListener("message", (event) => {
        let message: unknown;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          this.#callbacks.onError("连接消息无效");
          return;
        }

        if (!isServerMessage(message)) {
          this.#callbacks.onError("连接消息无效");
          return;
        }

        if (message.type === "ready" && !ready) {
          ready = true;
          resolve();
        }
        this.#callbacks.onMessage(message);
      });

      socket.addEventListener("error", () => {
        if (!ready) {
          reject(new Error("无法连接 Toss"));
        } else {
          this.#callbacks.onError("连接发生错误");
        }
      });

      socket.addEventListener("close", (event) => {
        if (!ready) {
          reject(new Error(event.reason || "二维码已失效"));
        }
        this.#callbacks.onClose();
      });
    });
  }

  send(message: SignalMessage): void {
    if (this.#socket?.readyState !== WebSocket.OPEN) {
      throw new Error("连接尚未准备好");
    }
    this.#socket.send(JSON.stringify(message));
  }

  close(): void {
    this.#socket?.close(1000, "页面关闭");
  }
}

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { PeerRole } from "./signaling.js";

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface Session {
  readonly id: string;
  readonly receiverToken: string;
  readonly createdAt: number;
  expiresAt: number;
  receiver: SocketLike | undefined;
  sender: SocketLike | undefined;
}

export type AttachResult =
  | { ok: true; expiresAt: number; peer?: SocketLike }
  | {
      ok: false;
      code:
        | "session_not_found"
        | "receiver_unauthorized"
        | "receiver_exists"
        | "receiver_unavailable"
        | "session_busy";
    };

const SOCKET_OPEN = 1;

function tokenMatches(expected: string, actual: string | undefined): boolean {
  if (!actual) {
    return false;
  }
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export class SessionStore {
  readonly #sessions = new Map<string, Session>();
  readonly #now: () => number;
  readonly #waitingTtlMs: number;
  readonly #pairedTtlMs: number;
  readonly #maxSessions: number;

  constructor(options?: {
    now?: () => number;
    waitingTtlMs?: number;
    pairedTtlMs?: number;
    maxSessions?: number;
  }) {
    this.#now = options?.now ?? Date.now;
    this.#waitingTtlMs = options?.waitingTtlMs ?? 10 * 60_000;
    this.#pairedTtlMs = options?.pairedTtlMs ?? 2 * 60 * 60_000;
    this.#maxSessions = options?.maxSessions ?? 1_000;
  }

  get size(): number {
    return this.#sessions.size;
  }

  create(): { id: string; receiverToken: string; expiresAt: number } {
    this.cleanupExpired();
    if (this.#sessions.size >= this.#maxSessions) {
      throw new Error("active_session_limit");
    }

    let id = randomBytes(18).toString("base64url");
    while (this.#sessions.has(id)) {
      id = randomBytes(18).toString("base64url");
    }
    const receiverToken = randomBytes(18).toString("base64url");

    const createdAt = this.#now();
    const session: Session = {
      id,
      receiverToken,
      createdAt,
      expiresAt: createdAt + this.#waitingTtlMs,
      receiver: undefined,
      sender: undefined,
    };
    this.#sessions.set(id, session);
    return { id, receiverToken, expiresAt: session.expiresAt };
  }

  has(id: string): boolean {
    this.cleanupExpired();
    return this.#sessions.has(id);
  }

  attach(id: string, role: PeerRole, socket: SocketLike, token?: string): AttachResult {
    this.cleanupExpired();
    const session = this.#sessions.get(id);
    if (!session) {
      return { ok: false, code: "session_not_found" };
    }

    if (role === "receiver") {
      if (!tokenMatches(session.receiverToken, token)) {
        return { ok: false, code: "receiver_unauthorized" };
      }
      if (session.receiver && session.receiver.readyState === SOCKET_OPEN) {
        return { ok: false, code: "receiver_exists" };
      }
      session.receiver = socket;
      return {
        ok: true,
        expiresAt: session.expiresAt,
        ...(session.sender ? { peer: session.sender } : {}),
      };
    }

    if (!session.receiver || session.receiver.readyState !== SOCKET_OPEN) {
      return { ok: false, code: "receiver_unavailable" };
    }
    if (session.sender && session.sender.readyState === SOCKET_OPEN) {
      return { ok: false, code: "session_busy" };
    }

    session.sender = socket;
    session.expiresAt = this.#now() + this.#pairedTtlMs;
    return { ok: true, expiresAt: session.expiresAt, peer: session.receiver };
  }

  peerFor(id: string, role: PeerRole, socket: SocketLike): SocketLike | undefined {
    const session = this.#sessions.get(id);
    if (!session) {
      return undefined;
    }
    if (role === "receiver" && session.receiver === socket) {
      return session.sender;
    }
    if (role === "sender" && session.sender === socket) {
      return session.receiver;
    }
    return undefined;
  }

  detach(id: string, role: PeerRole, socket: SocketLike): SocketLike | undefined {
    const session = this.#sessions.get(id);
    if (!session) {
      return undefined;
    }

    let peer: SocketLike | undefined;
    if (role === "receiver" && session.receiver === socket) {
      session.receiver = undefined;
      peer = session.sender;
    } else if (role === "sender" && session.sender === socket) {
      session.sender = undefined;
      peer = session.receiver;
    }

    if (!session.receiver && !session.sender) {
      this.#sessions.delete(id);
    }
    return peer;
  }

  cleanupExpired(): void {
    const now = this.#now();
    for (const [id, session] of this.#sessions) {
      if (session.expiresAt > now) {
        continue;
      }
      session.receiver?.close(4001, "会话已过期");
      session.sender?.close(4001, "会话已过期");
      this.#sessions.delete(id);
    }
  }
}

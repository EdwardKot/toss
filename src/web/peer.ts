import type { SignalMessage, SignalingClient } from "./signaling.js";
import {
  ALL_CHANNEL_LABELS,
  isReverseChannel,
  REVERSE_CHANNEL_LABEL,
  transferLane,
} from "./transfer-protocol.js";

type PeerMode = "receiver" | "sender";
type PeerState = "connecting" | "connected" | "disconnected" | "closed";

interface PeerCallbacks {
  onChannel(channel: RTCDataChannel): void;
  onChannelClosed?(label: string): void;
  onState(state: PeerState): void;
  onError(message: string): void;
}

const CONNECT_TIMEOUT_MS = 20_000;

export class PeerSession {
  readonly #mode: PeerMode;
  readonly #iceServers: RTCIceServer[];
  readonly #signaling: SignalingClient;
  readonly #callbacks: PeerCallbacks;
  #peer: RTCPeerConnection | undefined;
  readonly #channels = new Map<string, RTCDataChannel>();
  #pendingCandidates: (RTCIceCandidateInit | null)[] = [];
  #signalQueue = Promise.resolve();
  #connectTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    mode: PeerMode,
    iceServers: RTCIceServer[],
    signaling: SignalingClient,
    callbacks: PeerCallbacks,
  ) {
    this.#mode = mode;
    this.#iceServers = iceServers;
    this.#signaling = signaling;
    this.#callbacks = callbacks;
  }

  get channelOpen(): boolean {
    return this.#channels.get("toss")?.readyState === "open";
  }

  get reverseChannelOpen(): boolean {
    return this.#channels.get(REVERSE_CHANNEL_LABEL)?.readyState === "open";
  }

  beginOffer(): Promise<void> {
    if (this.#mode !== "receiver") {
      return Promise.resolve();
    }
    return this.#enqueueSignal(async () => {
      this.#resetPeer();
      const peer = this.#createPeer();
      for (const label of ALL_CHANNEL_LABELS) {
        this.#attachChannel(peer.createDataChannel(label, { ordered: true }));
      }
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      this.#signaling.send({ type: "description", description: offer });
    });
  }

  handleSignal(message: SignalMessage): Promise<void> {
    return this.#enqueueSignal(async () => {
      if (message.type === "candidate") {
        if (!this.#peer?.remoteDescription) {
          this.#pendingCandidates.push(message.candidate);
          return;
        }
        await this.#peer.addIceCandidate(message.candidate);
        return;
      }

      if (message.description.type === "offer" && this.#mode === "sender") {
        const preOfferCandidates = this.#peer ? [] : this.#pendingCandidates;
        this.#resetPeer();
        this.#pendingCandidates = preOfferCandidates;
        const peer = this.#createPeer();
        await peer.setRemoteDescription(message.description);
        await this.#flushCandidates(peer);
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        this.#signaling.send({ type: "description", description: answer });
        return;
      }

      if (message.description.type === "answer" && this.#mode === "receiver" && this.#peer) {
        await this.#peer.setRemoteDescription(message.description);
        await this.#flushCandidates(this.#peer);
      }
    });
  }

  peerLeft(): void {
    if (!this.channelOpen) {
      this.#resetPeer();
      this.#callbacks.onState("disconnected");
    }
  }

  close(): void {
    this.#clearConnectTimer();
    this.#closeChannels();
    this.#peer?.close();
    this.#peer = undefined;
    this.#pendingCandidates = [];
    this.#callbacks.onState("closed");
  }

  #enqueueSignal(task: () => Promise<void>): Promise<void> {
    const next = this.#signalQueue.then(task);
    this.#signalQueue = next.catch(() => {});
    return next;
  }

  #createPeer(): RTCPeerConnection {
    const peer = new RTCPeerConnection({ iceServers: this.#iceServers });
    this.#peer = peer;
    this.#callbacks.onState("connecting");
    this.#startConnectTimer(peer);

    peer.addEventListener("icecandidate", (event) => {
      try {
        this.#signaling.send({
          type: "candidate",
          candidate: event.candidate?.toJSON() ?? null,
        });
      } catch (error) {
        if (!this.channelOpen) {
          this.#callbacks.onError((error as Error).message);
        }
      }
    });

    peer.addEventListener("connectionstatechange", () => {
      if (this.#peer !== peer) {
        return;
      }
      switch (peer.connectionState) {
        case "connected":
          this.#clearConnectTimer();
          this.#callbacks.onState("connected");
          break;
        case "disconnected":
          this.#callbacks.onState("disconnected");
          break;
        case "failed":
          this.#clearConnectTimer();
          this.#callbacks.onError("设备无法直连，请确认在同一网络且未开启 VPN");
          break;
        case "closed":
          this.#clearConnectTimer();
          this.#callbacks.onState("closed");
          break;
      }
    });

    if (this.#mode === "sender") {
      peer.addEventListener("datachannel", (event) => this.#attachChannel(event.channel));
    }
    return peer;
  }

  #attachChannel(channel: RTCDataChannel): void {
    const lane = transferLane(channel.label);
    const reverse = isReverseChannel(channel.label);
    if (lane === undefined && !reverse) {
      channel.close();
      return;
    }

    this.#channels.set(channel.label, channel);
    channel.binaryType = "arraybuffer";
    channel.addEventListener("open", () => {
      if (lane === 0) {
        this.#clearConnectTimer();
      }
      this.#callbacks.onChannel(channel);
    }, { once: true });
    channel.addEventListener("close", () => {
      if (this.#channels.get(channel.label) === channel) {
        this.#channels.delete(channel.label);
      }
      this.#callbacks.onChannelClosed?.(channel.label);
      if (lane === 0) {
        this.#callbacks.onState("disconnected");
      }
    });
    channel.addEventListener("error", () => {
      if (lane === 0) {
        this.#callbacks.onError("传输连接发生错误");
      }
    });
  }

  async #flushCandidates(peer: RTCPeerConnection): Promise<void> {
    const candidates = this.#pendingCandidates;
    this.#pendingCandidates = [];
    for (const candidate of candidates) {
      await peer.addIceCandidate(candidate);
    }
  }

  #startConnectTimer(peer: RTCPeerConnection): void {
    this.#clearConnectTimer();
    this.#connectTimer = setTimeout(() => {
      if (this.#peer === peer && !this.channelOpen) {
        this.#callbacks.onError("连接超时，请确认两台设备在同一网络且未开启 VPN");
      }
    }, CONNECT_TIMEOUT_MS);
  }

  #clearConnectTimer(): void {
    if (this.#connectTimer) {
      clearTimeout(this.#connectTimer);
      this.#connectTimer = undefined;
    }
  }

  #resetPeer(): void {
    this.#clearConnectTimer();
    this.#closeChannels();
    this.#peer?.close();
    this.#peer = undefined;
    this.#pendingCandidates = [];
  }

  #closeChannels(): void {
    const channels = [...this.#channels.values()];
    this.#channels.clear();
    for (const channel of channels) {
      channel.close();
    }
  }
}

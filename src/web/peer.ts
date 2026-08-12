import type { SignalMessage, SignalingClient } from "./signaling.js";
import { TRANSFER_CHANNEL_LABELS, transferLane } from "./transfer-protocol.js";

type PeerMode = "receiver" | "sender";
type PeerState = "connecting" | "connected" | "disconnected" | "closed";

interface PeerCallbacks {
  onChannel(channel: RTCDataChannel): void;
  onState(state: PeerState): void;
  onError(message: string): void;
}

export class PeerSession {
  readonly #mode: PeerMode;
  readonly #iceServers: RTCIceServer[];
  readonly #signaling: SignalingClient;
  readonly #callbacks: PeerCallbacks;
  #peer: RTCPeerConnection | undefined;
  readonly #channels = new Map<string, RTCDataChannel>();
  #pendingCandidates: (RTCIceCandidateInit | null)[] = [];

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

  async beginOffer(): Promise<void> {
    if (this.#mode !== "receiver") {
      return;
    }

    this.#resetPeer();
    const peer = this.#createPeer();
    for (const label of TRANSFER_CHANNEL_LABELS) {
      this.#attachChannel(peer.createDataChannel(label, { ordered: true }));
    }
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    this.#signaling.send({ type: "description", description: offer });
  }

  async handleSignal(message: SignalMessage): Promise<void> {
    if (message.type === "candidate") {
      if (!this.#peer?.remoteDescription) {
        this.#pendingCandidates.push(message.candidate);
        return;
      }
      await this.#peer.addIceCandidate(message.candidate);
      return;
    }

    if (message.description.type === "offer" && this.#mode === "sender") {
      this.#resetPeer();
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
  }

  peerLeft(): void {
    if (!this.channelOpen) {
      this.#resetPeer();
      this.#callbacks.onState("disconnected");
    }
  }

  close(): void {
    this.#closeChannels();
    this.#peer?.close();
    this.#peer = undefined;
    this.#pendingCandidates = [];
    this.#callbacks.onState("closed");
  }

  #createPeer(): RTCPeerConnection {
    const peer = new RTCPeerConnection({ iceServers: this.#iceServers });
    this.#peer = peer;
    this.#callbacks.onState("connecting");

    peer.addEventListener("icecandidate", (event) => {
      try {
        this.#signaling.send({
          type: "candidate",
          candidate: event.candidate?.toJSON() ?? null,
        });
      } catch (error) {
        this.#callbacks.onError((error as Error).message);
      }
    });

    peer.addEventListener("connectionstatechange", () => {
      switch (peer.connectionState) {
        case "connected":
          this.#callbacks.onState("connected");
          break;
        case "disconnected":
          this.#callbacks.onState("disconnected");
          break;
        case "failed":
          this.#callbacks.onError("设备无法直连");
          break;
        case "closed":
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
    if (lane === undefined) {
      channel.close();
      return;
    }

    this.#channels.set(channel.label, channel);
    channel.binaryType = "arraybuffer";
    channel.addEventListener("open", () => this.#callbacks.onChannel(channel), { once: true });
    channel.addEventListener("close", () => {
      if (this.#channels.get(channel.label) === channel) {
        this.#channels.delete(channel.label);
      }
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

  #resetPeer(): void {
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

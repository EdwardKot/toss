import { PeerSession } from "./peer.js";
import {
  canUseFileSystemPhotoPicker,
  isSupportedPhoto,
  openPhotosWithFileSystemPicker,
} from "./photo-picker.js";
import {
  ReceiverTransfer,
  type DirectoryHandleLike,
} from "./receiver-transfer.js";
import { canChoosePhotos } from "./sender-controls.js";
import { SenderTransfer } from "./sender-transfer.js";
import { SignalingClient, type ServerMessage } from "./signaling.js";
import { transferLane } from "./transfer-protocol.js";

interface AppConfig {
  iceServers: RTCIceServer[];
}

interface SessionResponse {
  sessionId: string;
  senderUrl: string;
  expiresAt: number;
  qrSvg: string;
}

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker(options?: { mode?: "read" | "readwrite" }): Promise<DirectoryHandleLike>;
}

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) {
    throw new Error(`Missing element: ${id}`);
  }
  return value as T;
}

function setStatus(target: HTMLElement, message: string, tone?: "success" | "error"): void {
  target.textContent = message;
  if (tone) {
    target.dataset.tone = tone;
  } else {
    delete target.dataset.tone;
  }
}

function createProgressRenderer(
  container: HTMLElement,
  percentLabel: HTMLElement,
  bar: HTMLElement,
): (completed: number, total: number) => void {
  let frame = 0;
  let latestCompleted = 0;
  let latestTotal = 0;

  return (completed, total) => {
    latestCompleted = completed;
    latestTotal = total;
    container.hidden = false;
    if (frame) {
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = 0;
      const percent = latestTotal === 0 ? 100 : Math.min(100, Math.round((latestCompleted / latestTotal) * 100));
      percentLabel.textContent = `${percent}%`;
      bar.style.width = `${percent}%`;
    });
  };
}

async function loadConfig(): Promise<AppConfig> {
  const response = await fetch("/api/config", { cache: "no-store" });
  if (!response.ok) {
    throw new Error("无法读取连接配置");
  }
  return response.json() as Promise<AppConfig>;
}

function senderSessionId(): string | undefined {
  const match = window.location.pathname.match(/^\/s\/([A-Za-z0-9_-]{20,64})$/);
  return match?.[1];
}

async function runReceiver(config: AppConfig): Promise<void> {
  const view = element<HTMLElement>("receiver-view");
  const startView = element<HTMLElement>("receiver-start");
  const sessionView = element<HTMLElement>("receiver-session");
  const chooseButton = element<HTMLButtonElement>("choose-directory");
  const hint = element<HTMLElement>("receiver-hint");
  const qrCode = element<HTMLImageElement>("qr-code");
  const status = element<HTMLElement>("receiver-status");
  const progress = element<HTMLElement>("receiver-progress");
  const fileLabel = element<HTMLElement>("receiver-file");
  const percentLabel = element<HTMLElement>("receiver-percent");
  const progressBar = element<HTMLElement>("receiver-bar");
  const restart = element<HTMLButtonElement>("receiver-restart");
  const renderProgress = createProgressRenderer(progress, percentLabel, progressBar);
  const pickerWindow = window as unknown as DirectoryPickerWindow;

  view.hidden = false;
  if (typeof pickerWindow.showDirectoryPicker !== "function") {
    chooseButton.disabled = true;
    hint.textContent = "请使用 Chrome 或 Edge";
    setStatus(status, "当前浏览器无法选择保存位置", "error");
    return;
  }

  let signaling: SignalingClient | undefined;
  let peer: PeerSession | undefined;
  let transfer: ReceiverTransfer | undefined;
  const pendingChannels: RTCDataChannel[] = [];
  let qrObjectUrl: string | undefined;

  const fail = (message: string) => {
    setStatus(status, message, "error");
    restart.hidden = false;
  };

  restart.addEventListener("click", () => window.location.reload());
  window.addEventListener("beforeunload", () => {
    signaling?.close();
    peer?.close();
    if (qrObjectUrl) {
      URL.revokeObjectURL(qrObjectUrl);
    }
  });

  chooseButton.addEventListener("click", async () => {
    chooseButton.disabled = true;
    try {
      const directory = await pickerWindow.showDirectoryPicker({ mode: "readwrite" });
      const response = await fetch("/api/sessions", { method: "POST" });
      if (!response.ok) {
        throw new Error("无法创建传输二维码");
      }
      const session = await response.json() as SessionResponse;

      signaling = new SignalingClient(session.sessionId, "receiver", {
        onMessage(message: ServerMessage) {
          if (message.type === "peer-joined") {
            setStatus(status, "正在连接");
            void peer?.beginOffer().catch((error) => fail((error as Error).message));
          } else if (message.type === "peer-left") {
            peer?.peerLeft();
            if (!peer?.channelOpen) {
              setStatus(status, "等待手机扫码");
            }
          } else if (message.type === "description" || message.type === "candidate") {
            void peer?.handleSignal(message).catch((error) => fail((error as Error).message));
          } else if (message.type === "error" && message.code !== "peer_unavailable") {
            fail(message.message);
          }
        },
        onClose() {
          if (!peer?.channelOpen) {
            fail("配对连接已断开");
          }
        },
        onError: fail,
      });

      peer = new PeerSession("receiver", config.iceServers, signaling, {
        onChannel(channel) {
          const lane = transferLane(channel.label);
          if (lane === undefined) {
            return;
          }
          if (lane !== 0) {
            if (transfer) {
              transfer.addChannel(channel);
            } else {
              pendingChannels.push(channel);
            }
            return;
          }

          transfer = new ReceiverTransfer(channel, directory, {
            onFile(name, index, total) {
              fileLabel.textContent = `${index}/${total} · ${name}`;
              setStatus(status, "正在接收");
            },
            onProgress: renderProgress,
            onComplete(fileCount) {
              renderProgress(1, 1);
              setStatus(status, `已接收 ${fileCount} 张照片`, "success");
              fileLabel.textContent = "传输完成";
            },
            onError: fail,
          });
          for (const pending of pendingChannels.splice(0)) {
            transfer.addChannel(pending);
          }
          setStatus(status, "手机已连接", "success");
        },
        onState(state) {
          if (state === "connecting") {
            transfer = undefined;
            pendingChannels.length = 0;
          } else if (state === "disconnected" && !peer?.channelOpen) {
            setStatus(status, "等待重新连接");
          }
        },
        onError: fail,
      });

      await signaling.connect();
      qrObjectUrl = URL.createObjectURL(new Blob([session.qrSvg], { type: "image/svg+xml" }));
      qrCode.src = qrObjectUrl;
      startView.hidden = true;
      sessionView.hidden = false;
      setStatus(status, "等待手机扫码");
    } catch (error) {
      chooseButton.disabled = false;
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      fail((error as Error).message);
      startView.hidden = true;
      sessionView.hidden = false;
    }
  });
}

async function runSender(sessionId: string, config: AppConfig): Promise<void> {
  const view = element<HTMLElement>("sender-view");
  const chooseButton = element<HTMLButtonElement>("choose-photos");
  const input = element<HTMLInputElement>("photo-input");
  const status = element<HTMLElement>("sender-status");
  const progress = element<HTMLElement>("sender-progress");
  const fileLabel = element<HTMLElement>("sender-file");
  const percentLabel = element<HTMLElement>("sender-percent");
  const progressBar = element<HTMLElement>("sender-bar");
  const renderProgress = createProgressRenderer(progress, percentLabel, progressBar);

  view.hidden = false;
  let transfer: SenderTransfer | undefined;
  let peer: PeerSession | undefined;
  let connectionReady = false;
  let sending = false;
  const pendingChannels: RTCDataChannel[] = [];

  const updateChooseButton = () => {
    chooseButton.disabled = !canChoosePhotos({
      connectionReady,
      channelOpen: peer?.channelOpen ?? false,
      transferReady: Boolean(transfer),
      sending,
    });
  };

  const fail = (message: string) => {
    setStatus(status, message, "error");
    updateChooseButton();
  };

  const signaling = new SignalingClient(sessionId, "sender", {
    onMessage(message) {
      if (message.type === "description" || message.type === "candidate") {
        void peer?.handleSignal(message).catch((error) => fail((error as Error).message));
      } else if (message.type === "peer-left") {
        peer?.peerLeft();
      } else if (message.type === "error" && message.code !== "peer_unavailable") {
        fail(message.message);
      }
    },
    onClose() {
      if (!peer?.channelOpen) {
        fail("二维码已失效");
      }
    },
    onError: fail,
  });

  peer = new PeerSession("sender", config.iceServers, signaling, {
    onChannel(channel) {
      const lane = transferLane(channel.label);
      if (lane === undefined) {
        return;
      }
      if (lane !== 0) {
        if (transfer) {
          transfer.addChannel(channel);
        } else {
          pendingChannels.push(channel);
        }
        return;
      }

      transfer = new SenderTransfer(channel, {
        onFile(name, index, total) {
          fileLabel.textContent = `${index}/${total} · ${name}`;
          setStatus(status, "正在发送");
        },
        onProgress: renderProgress,
      });
      for (const pending of pendingChannels.splice(0)) {
        transfer.addChannel(pending);
      }
      updateChooseButton();
      setStatus(status, "已连接", "success");
    },
    onState(state) {
      if (state === "connecting") {
        connectionReady = false;
        transfer = undefined;
        pendingChannels.length = 0;
        updateChooseButton();
        setStatus(status, "正在连接");
      } else if (state === "connected") {
        connectionReady = true;
        updateChooseButton();
      } else if (state === "disconnected") {
        connectionReady = false;
        updateChooseButton();
        setStatus(status, "连接已断开", "error");
      } else if (state === "closed") {
        connectionReady = false;
        updateChooseButton();
      }
    },
    onError(message) {
      connectionReady = false;
      fail(message);
    },
  });

  const sendFiles = async (files: File[]) => {
    if (!transfer || files.length === 0) {
      return;
    }
    if (files.some((file) => !isSupportedPhoto(file))) {
      fail("请选择 JPG、HEIC、PNG、WebP、AVIF 或 GIF 照片");
      return;
    }

    sending = true;
    updateChooseButton();
    progress.hidden = false;
    renderProgress(0, files.reduce((sum, file) => sum + file.size, 0));
    try {
      await transfer.send(files);
      renderProgress(1, 1);
      setStatus(status, `已发送 ${files.length} 张照片`, "success");
      fileLabel.textContent = "传输完成";
    } catch (error) {
      fail((error as Error).message);
    } finally {
      sending = false;
      updateChooseButton();
    }
  };

  chooseButton.addEventListener("click", async () => {
    if (!canUseFileSystemPhotoPicker()) {
      input.click();
      return;
    }
    try {
      await sendFiles(await openPhotosWithFileSystemPicker());
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      fail((error as Error).message);
    }
  });

  input.addEventListener("change", async () => {
    const files = Array.from(input.files ?? []);
    input.value = "";
    await sendFiles(files);
  });

  window.addEventListener("beforeunload", () => {
    signaling.close();
    peer?.close();
  });

  try {
    await signaling.connect();
    setStatus(status, "等待电脑连接");
  } catch (error) {
    fail((error as Error).message);
  }
}

async function main(): Promise<void> {
  const config = await loadConfig();
  const sessionId = senderSessionId();
  if (sessionId) {
    await runSender(sessionId, config);
  } else {
    await runReceiver(config);
  }
}

main().catch((error) => {
  const sessionId = senderSessionId();
  const status = element<HTMLElement>(sessionId ? "sender-status" : "receiver-status");
  setStatus(status, (error as Error).message, "error");
});

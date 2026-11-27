import {
  clearSavedDirectoryHandle,
  loadSavedDirectoryHandle,
  saveDirectoryHandle,
  type PersistedDirectoryHandle,
} from "./directory-store.js";
import { DownloadDirectory, type SavedDownload } from "./mobile-sink.js";
import { PeerSession } from "./peer.js";
import {
  canUseFileSystemPhotoPicker,
  openFilesWithFileSystemPicker,
} from "./photo-picker.js";
import {
  ReceiverTransfer,
  type DirectoryHandleLike,
} from "./receiver-transfer.js";
import { canChoosePhotos } from "./sender-controls.js";
import { SenderTransfer } from "./sender-transfer.js";
import { SignalingClient, type ServerMessage } from "./signaling.js";
import { isReverseChannel, transferLane } from "./transfer-protocol.js";

interface AppConfig {
  iceServers: RTCIceServer[];
}

interface SessionResponse {
  sessionId: string;
  receiverToken: string;
  senderUrl: string;
  expiresAt: number;
  qrSvg: string;
}

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?(options?: {
    id?: string;
    mode?: "read" | "readwrite";
    startIn?: "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos";
  }): Promise<PersistedDirectoryHandle>;
}

interface WakeLockSentinelLike {
  release(): Promise<void>;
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

function createWakeLockGuard() {
  let activeCount = 0;
  let requesting = false;
  let sentinel: WakeLockSentinelLike | undefined;

  const acquire = async () => {
    activeCount += 1;
    if (sentinel || requesting) {
      return;
    }
    requesting = true;
    try {
      const wakeLock = (navigator as Navigator & {
        wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> };
      }).wakeLock;
      const acquired = await wakeLock?.request("screen");
      if (!acquired) {
        return;
      }
      if (activeCount === 0) {
        void acquired.release().catch(() => {});
      } else {
        sentinel = acquired;
      }
    } catch {
      // Ignore when Wake Lock is unsupported or denied.
    } finally {
      requesting = false;
    }
  };

  const release = () => {
    activeCount = Math.max(0, activeCount - 1);
    if (activeCount === 0 && sentinel) {
      const current = sentinel;
      sentinel = undefined;
      void current.release().catch(() => {});
    }
  };

  return { acquire, release };
}

function createDownloadShelf(container: HTMLElement, list: HTMLElement) {
  const items: SavedDownload[] = [];

  const clear = () => {
    for (const item of items.splice(0)) {
      item.dispose();
    }
    list.replaceChildren();
    container.hidden = true;
  };

  const add = (item: SavedDownload) => {
    items.push(item);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "download-chip";
    button.textContent = `保存 ${item.name}`;
    button.addEventListener("click", () => item.triggerDownload());
    list.append(button);
    container.hidden = false;
  };

  return { add, clear };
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

function hasDroppedDirectory(dataTransfer: DataTransfer): boolean {
  for (const item of Array.from(dataTransfer.items ?? [])) {
    const entry = (item as DataTransferItem & {
      webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
    }).webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      return true;
    }
  }
  return false;
}

async function runReceiver(config: AppConfig): Promise<void> {
  const view = element<HTMLElement>("receiver-view");
  const qrFrame = element<HTMLElement>("qr-frame");
  const qrCode = element<HTMLImageElement>("qr-code");
  const status = element<HTMLElement>("receiver-status");
  const actions = element<HTMLElement>("receiver-actions");
  const sendButton = element<HTMLButtonElement>("receiver-send");
  const fileInput = element<HTMLInputElement>("receiver-file-input");
  const folderRow = element<HTMLElement>("receiver-folder-row");
  const restoreDirectoryButton = element<HTMLButtonElement>("restore-directory");
  const chooseDirectoryButton = element<HTMLButtonElement>("choose-directory");
  const useDefaultDownloadButton = element<HTMLButtonElement>("use-default-download");
  const hint = element<HTMLElement>("receiver-hint");
  const progress = element<HTMLElement>("receiver-progress");
  const fileLabel = element<HTMLElement>("receiver-file");
  const percentLabel = element<HTMLElement>("receiver-percent");
  const progressBar = element<HTMLElement>("receiver-bar");
  const downloadsBox = element<HTMLElement>("receiver-downloads");
  const downloadsList = element<HTMLElement>("receiver-download-list");
  const restart = element<HTMLButtonElement>("receiver-restart");

  const renderProgress = createProgressRenderer(progress, percentLabel, progressBar);
  const wakeLock = createWakeLockGuard();
  const downloadShelf = createDownloadShelf(downloadsBox, downloadsList);
  const pickerWindow = window as unknown as DirectoryPickerWindow;
  const supportsDirectoryPicker = typeof pickerWindow.showDirectoryPicker === "function";
  const desktopDownloads = new DownloadDirectory({
    batchZip: true,
    onSaved: (item) => downloadShelf.add(item),
  });

  view.hidden = false;

  let signaling: SignalingClient | undefined;
  let peer: PeerSession | undefined;
  let receiveTransfer: ReceiverTransfer | undefined;
  let reverseSender: SenderTransfer | undefined;
  let selectedDirectory: PersistedDirectoryHandle | undefined;
  let rememberedDirectory: PersistedDirectoryHandle | undefined;
  let directoryUserTouched = false;
  let batchUsedDownloads = false;
  let connectionReady = false;
  let sendingToPhone = false;
  let receivingFromPhone = false;
  const pendingChannels: RTCDataChannel[] = [];
  let qrObjectUrl: string | undefined;

  const updateControls = () => {
    sendButton.disabled = !canChoosePhotos({
      connectionReady,
      channelOpen: peer?.reverseChannelOpen ?? false,
      transferReady: Boolean(reverseSender),
      sending: sendingToPhone,
    });

    if (!supportsDirectoryPicker) {
      restoreDirectoryButton.hidden = true;
      chooseDirectoryButton.hidden = true;
      useDefaultDownloadButton.hidden = true;
      hint.textContent = "默认保存到「下载」（多文件自动无压缩打包 ZIP）";
      return;
    }

    restoreDirectoryButton.disabled = receivingFromPhone;
    chooseDirectoryButton.disabled = receivingFromPhone;
    useDefaultDownloadButton.disabled = receivingFromPhone;

    if (selectedDirectory) {
      restoreDirectoryButton.hidden = true;
      chooseDirectoryButton.className = "secondary";
      chooseDirectoryButton.textContent = `直写目录：${selectedDirectory.name}（更换）`;
      chooseDirectoryButton.hidden = false;
      useDefaultDownloadButton.hidden = false;
      hint.textContent = "文件将直接写入所选子目录，不打包 ZIP";
      return;
    }

    useDefaultDownloadButton.hidden = true;
    if (rememberedDirectory) {
      restoreDirectoryButton.textContent = `直写到「${rememberedDirectory.name}」`;
      restoreDirectoryButton.hidden = false;
      chooseDirectoryButton.className = "text-button";
      chooseDirectoryButton.textContent = "换个子目录";
      chooseDirectoryButton.hidden = false;
      hint.textContent = "默认保存到「下载」（多文件无压缩打包 ZIP）；可一键恢复上次目录直写";
    } else {
      restoreDirectoryButton.hidden = true;
      chooseDirectoryButton.className = "secondary";
      chooseDirectoryButton.textContent = "选择保存位置（可选）";
      chooseDirectoryButton.hidden = false;
      hint.textContent = "默认保存到「下载」（多文件无压缩打包 ZIP）；超大批量可选子目录直写";
    }
  };

  const fail = (message: string) => {
    if (receivingFromPhone) {
      receivingFromPhone = false;
      wakeLock.release();
    }
    setStatus(status, message, "error");
    restart.hidden = false;
    updateControls();
  };

  const currentReceiveDirectory = (): DirectoryHandleLike => {
    batchUsedDownloads = !selectedDirectory;
    return selectedDirectory ?? desktopDownloads;
  };

  const sendFilesToPhone = async (files: File[]) => {
    if (!reverseSender || files.length === 0 || sendingToPhone) {
      return;
    }
    sendingToPhone = true;
    updateControls();
    progress.hidden = false;
    renderProgress(0, files.reduce((sum, file) => sum + file.size, 0));
    await wakeLock.acquire();
    try {
      await reverseSender.send(files);
      if (!receivingFromPhone) {
        renderProgress(1, 1);
        fileLabel.textContent = "发送完成";
      }
      setStatus(status, `已发送 ${files.length} 个文件到手机`, "success");
    } catch (error) {
      setStatus(status, (error as Error).message, "error");
    } finally {
      sendingToPhone = false;
      wakeLock.release();
      updateControls();
    }
  };

  if (supportsDirectoryPicker) {
    void loadSavedDirectoryHandle().then(async (saved) => {
      if (!saved || directoryUserTouched) {
        return;
      }
      rememberedDirectory = saved;
      try {
        if (
          !receivingFromPhone &&
          (await saved.queryPermission?.({ mode: "readwrite" })) === "granted" &&
          !directoryUserTouched
        ) {
          selectedDirectory = saved;
        }
      } catch {
        // Keep handle for user-gesture permission prompt.
      }
      updateControls();
    });
  }

  restoreDirectoryButton.addEventListener("click", async () => {
    if (!rememberedDirectory || receivingFromPhone) {
      return;
    }
    try {
      const state = await rememberedDirectory.requestPermission?.({ mode: "readwrite" }) ?? "granted";
      if (state === "granted") {
        directoryUserTouched = true;
        selectedDirectory = rememberedDirectory;
        updateControls();
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") {
        directoryUserTouched = true;
        rememberedDirectory = undefined;
        await clearSavedDirectoryHandle();
        setStatus(status, "上次记住的子目录已不存在，已保持默认保存到下载目录", "error");
        updateControls();
        return;
      }
      setStatus(status, "无法恢复目录权限，请重新选择子目录", "error");
    }
  });

  chooseDirectoryButton.addEventListener("click", async () => {
    if (!pickerWindow.showDirectoryPicker || receivingFromPhone) {
      return;
    }
    try {
      const directory = await pickerWindow.showDirectoryPicker({
        id: "toss-receive",
        mode: "readwrite",
        startIn: "downloads",
      });
      directoryUserTouched = true;
      selectedDirectory = directory;
      rememberedDirectory = directory;
      await saveDirectoryHandle(directory);
      updateControls();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      if (error instanceof DOMException && error.name === "SecurityError") {
        setStatus(status, "浏览器限制不能直选桌面或下载根目录，请在其中新建子文件夹后再选", "error");
        return;
      }
      setStatus(status, (error as Error).message, "error");
    }
  });

  useDefaultDownloadButton.addEventListener("click", () => {
    if (receivingFromPhone) {
      return;
    }
    directoryUserTouched = true;
    selectedDirectory = undefined;
    updateControls();
  });

  sendButton.addEventListener("click", async () => {
    if (!canUseFileSystemPhotoPicker()) {
      fileInput.click();
      return;
    }
    try {
      await sendFilesToPhone(await openFilesWithFileSystemPicker());
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      setStatus(status, (error as Error).message, "error");
    }
  });

  fileInput.addEventListener("change", async () => {
    const files = Array.from(fileInput.files ?? []);
    fileInput.value = "";
    await sendFilesToPhone(files);
  });

  let dragDepth = 0;
  view.addEventListener("dragenter", (event) => {
    if (!reverseSender || !peer?.reverseChannelOpen) {
      return;
    }
    event.preventDefault();
    dragDepth += 1;
    view.classList.add("is-dragging");
  });
  view.addEventListener("dragover", (event) => {
    if (!reverseSender || !peer?.reverseChannelOpen) {
      return;
    }
    event.preventDefault();
  });
  view.addEventListener("dragleave", () => {
    if (dragDepth === 0) {
      return;
    }
    dragDepth -= 1;
    if (dragDepth === 0) {
      view.classList.remove("is-dragging");
    }
  });
  view.addEventListener("drop", async (event) => {
    event.preventDefault();
    dragDepth = 0;
    view.classList.remove("is-dragging");
    if (!reverseSender || !peer?.reverseChannelOpen) {
      return;
    }
    if (event.dataTransfer && hasDroppedDirectory(event.dataTransfer)) {
      setStatus(status, "暂不支持直接拖拽文件夹，请选择具体文件", "error");
      return;
    }
    const files = Array.from(event.dataTransfer?.files ?? []);
    await sendFilesToPhone(files);
  });

  restart.addEventListener("click", () => window.location.reload());
  window.addEventListener("beforeunload", () => {
    desktopDownloads.disposeAll();
    signaling?.close();
    peer?.close();
    if (qrObjectUrl) {
      URL.revokeObjectURL(qrObjectUrl);
    }
  });

  try {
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
            qrFrame.hidden = false;
            actions.hidden = true;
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
    }, session.receiverToken);

    peer = new PeerSession("receiver", config.iceServers, signaling, {
      onChannel(channel) {
        if (isReverseChannel(channel.label)) {
          reverseSender = new SenderTransfer(channel, {
            onFile(name, index, total) {
              fileLabel.textContent = `发送 ${index}/${total} · ${name}`;
              setStatus(status, "正在发送到手机");
            },
            onProgress: renderProgress,
          });
          updateControls();
          return;
        }

        const lane = transferLane(channel.label);
        if (lane === undefined) {
          return;
        }
        if (lane !== 0) {
          if (receiveTransfer) {
            receiveTransfer.addChannel(channel);
          } else {
            pendingChannels.push(channel);
          }
          return;
        }

        receiveTransfer = new ReceiverTransfer(channel, currentReceiveDirectory, {
          onFile(name, index, total) {
            if (!receivingFromPhone) {
              receivingFromPhone = true;
              if (batchUsedDownloads) {
                downloadShelf.clear();
              }
              void wakeLock.acquire();
              updateControls();
            }
            fileLabel.textContent = `接收 ${index}/${total} · ${name}`;
            setStatus(status, "正在接收手机文件");
          },
          onProgress: renderProgress,
          onComplete(fileCount) {
            if (receivingFromPhone) {
              receivingFromPhone = false;
              wakeLock.release();
            }
            if (!sendingToPhone) {
              renderProgress(1, 1);
              fileLabel.textContent = "接收完成";
            }
            const summary = batchUsedDownloads && fileCount >= 2
              ? `已打包保存 ${fileCount} 个文件（ZIP）`
              : `已接收 ${fileCount} 个文件`;
            setStatus(status, summary, "success");
            updateControls();
          },
          onError: fail,
        });
        for (const pending of pendingChannels.splice(0)) {
          receiveTransfer.addChannel(pending);
        }
        qrFrame.hidden = true;
        actions.hidden = false;
        folderRow.hidden = false;
        restart.hidden = false;
        setStatus(status, "手机已连接", "success");
        updateControls();
      },
      onChannelClosed() {
        updateControls();
      },
      onState(state) {
        if (state === "connecting") {
          connectionReady = false;
          receiveTransfer = undefined;
          reverseSender = undefined;
          pendingChannels.length = 0;
          updateControls();
        } else if (state === "connected") {
          connectionReady = true;
          if (!sendingToPhone && !receivingFromPhone && peer?.channelOpen) {
            setStatus(status, "手机已连接", "success");
          }
          updateControls();
        } else if (state === "disconnected") {
          connectionReady = false;
          if (!peer?.channelOpen) {
            setStatus(status, "连接已断开", "error");
            restart.hidden = false;
          }
          updateControls();
        } else if (state === "closed") {
          connectionReady = false;
          updateControls();
        }
      },
      onError: fail,
    });

    await signaling.connect();
    qrObjectUrl = URL.createObjectURL(new Blob([session.qrSvg], { type: "image/svg+xml" }));
    qrCode.src = qrObjectUrl;
    qrFrame.hidden = false;
    folderRow.hidden = false;
    setStatus(status, "等待手机扫码");
    updateControls();
  } catch (error) {
    fail((error as Error).message);
  }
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
  const downloadsBox = element<HTMLElement>("sender-downloads");
  const downloadsList = element<HTMLElement>("sender-download-list");

  const renderProgress = createProgressRenderer(progress, percentLabel, progressBar);
  const wakeLock = createWakeLockGuard();
  const downloadShelf = createDownloadShelf(downloadsBox, downloadsList);
  const mobileDownloads = new DownloadDirectory({
    onSaved: (item) => downloadShelf.add(item),
  });

  view.hidden = false;
  let transfer: SenderTransfer | undefined;
  let reverseReceiver: ReceiverTransfer | undefined;
  let peer: PeerSession | undefined;
  let connectionReady = false;
  let sending = false;
  let receivingFromMac = false;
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
    if (receivingFromMac) {
      receivingFromMac = false;
      wakeLock.release();
    }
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
      if (isReverseChannel(channel.label)) {
        reverseReceiver = new ReceiverTransfer(channel, mobileDownloads, {
          onFile(name, index, total) {
            if (!receivingFromMac) {
              receivingFromMac = true;
              downloadShelf.clear();
              void wakeLock.acquire();
            }
            fileLabel.textContent = `接收 ${index}/${total} · ${name}`;
            setStatus(status, "正在接收电脑文件");
          },
          onProgress: renderProgress,
          onComplete(fileCount) {
            if (receivingFromMac) {
              receivingFromMac = false;
              wakeLock.release();
            }
            if (!sending) {
              renderProgress(1, 1);
              fileLabel.textContent = "接收完成";
            }
            setStatus(status, `已接收 ${fileCount} 个文件`, "success");
          },
          onError: fail,
        });
        return;
      }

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
          fileLabel.textContent = `发送 ${index}/${total} · ${name}`;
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
        reverseReceiver = undefined;
        pendingChannels.length = 0;
        updateChooseButton();
        setStatus(status, "正在连接");
      } else if (state === "connected") {
        connectionReady = true;
        if (!sending && !receivingFromMac && peer?.channelOpen) {
          setStatus(status, "已连接", "success");
        }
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

    sending = true;
    updateChooseButton();
    progress.hidden = false;
    renderProgress(0, files.reduce((sum, file) => sum + file.size, 0));
    await wakeLock.acquire();
    try {
      await transfer.send(files);
      if (!receivingFromMac) {
        renderProgress(1, 1);
        fileLabel.textContent = "发送完成";
      }
      setStatus(status, `已发送 ${files.length} 个文件`, "success");
    } catch (error) {
      fail((error as Error).message);
    } finally {
      sending = false;
      wakeLock.release();
      updateChooseButton();
    }
  };

  chooseButton.addEventListener("click", async () => {
    if (!canUseFileSystemPhotoPicker()) {
      input.click();
      return;
    }
    try {
      await sendFiles(await openFilesWithFileSystemPicker());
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
    mobileDownloads.disposeAll();
    signaling.close();
    peer?.close();
  });

  void reverseReceiver;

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

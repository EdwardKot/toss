# Toss

Toss 是一个零安装、无账号的浏览器直传工具，主打 **手机 → 电脑大批量直传**，同时支持轻量的 **电脑 → 手机反向传输**。

```text
电脑: 打开网页 → 立即显示二维码 → 连接后发文件，接收文件默认直达「下载」（单文件直出 / 多文件无压缩 ZIP）
手机: 扫描二维码 → 选择文件自动发送 / 接收电脑文件自动落盘到下载目录
```

文件通过 WebRTC DataChannel 在浏览器之间直接传输；Node.js 服务只托管网页并转发 WebRTC signaling，不保存或中转文件。

## 当前能力

- 电脑打开网页直接出二维码，默认零点击接收：
  - **1 个文件**：直接落盘电脑默认「下载」目录；
  - **2 个及以上文件**：通过 OPFS 零内存拷贝拼装 1 个无压缩 ZIP（支持 ZIP64 与 UTF-8 文件名）直接落盘「下载」目录，避免多文件下载拦截，macOS 双击秒解；
  - **超大批量直写（可选，Chrome/Edge）**：可随时选择子目录（如 `下载/Toss`）切回 File System Access API 边收边写，并通过 IndexedDB 记住上次选定的子目录实现下次一键恢复；
- 双向任意文件直传：
  - **手机 → 电脑（主通道）**：最多 3 条可靠有序 DataChannel 并行传输独立文件；
  - **电脑 → 手机（反向通道）**：独立 `toss-reverse` 通道，支持按钮选择或直接拖拽到窗口即发；手机端优先通过 OPFS 流式暂存再逐文件下载到 `Download/`（Android 媒体扫描会自动将图片收入相册的 Download 相簿，其余文件留在下载目录），并提供防拦截的手动保存兜底按钮；
- 批次开始前预检重名（电脑端同名不覆盖、直接报错且不留半批文件）；
- 固定分块 + 发送端 `bufferedAmount` 与接收端 `file-ack` 端到端背压；
- 4 字节递增 `seq` 帧头隔离跨批次残留分片，通道中止可即时中断背压等待；
- 传输期间自动申请 Screen Wake Lock 防息屏；
- 随机短期二维码、单配对会话和明确失败状态。

当前不包含账号、云存储、传输历史、图片处理和 TURN 中继。

## 已知浏览器边界

- **Android Chrome**：不支持网页直接写入 `DCIM/` 相册目录，文件经由浏览器下载进入系统 `Download/` 目录（图片会由系统媒体扫描自动出现在相册的 `Download` 相簿，其余文件留在 `Download/`）；连续多文件下载可能触发浏览器多文件下载确认或通知。
- **iOS Safari**：文件保存在「文件 App → 下载项」，不会自动导入系统「照片」相册。
- **macOS Safari / Firefox**：不支持 `showDirectoryPicker`，电脑端接收时自动回退为浏览器下载。

## 本地运行

需要 Node.js 22：

```bash
npm install
npm run build
npm start
```

访问 `http://127.0.0.1:3210`。本机地址属于浏览器安全上下文，可用于 Mac 本地开发；手机真机访问必须通过 HTTPS 域名（或局域网测试按 [TESTING.md](./docs/TESTING.md) 配置 `PUBLIC_BASE_URL`）。

## 验证

```bash
npm run check
npm test
```

## 文档

- [产品与技术方案](./docs/PROJECT_PLAN.md)
- [Android → Mac 真机测试](./docs/TESTING.md)
- [自托管部署](./docs/DEPLOYMENT.md)
- [Coding agent 约束](./AGENTS.md)

## 开源许可

[MIT License](./LICENSE)

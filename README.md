# Toss

Toss 是一个零安装、无账号的浏览器直传工具，主打 **手机 → 电脑大批量直传**，同时支持轻量的 **电脑 → 手机反向传输**。

```text
电脑: 打开网页 → 立即显示二维码 → 连接后发文件或按需选保存目录
手机: 扫描二维码 → 选择文件自动发送 / 接收电脑文件自动落盘到下载目录
```

文件通过 WebRTC DataChannel 在浏览器之间直接传输；Node.js 服务只托管网页并转发 WebRTC signaling，不保存或中转文件。

## 当前能力

- 电脑打开网页直接出二维码，无需提前选目录；手机首次发文件时再提示选择保存位置（也可提前预设）；
- 双向任意文件直传：
  - **手机 → 电脑（主通道）**：最多 3 条可靠有序 DataChannel 并行传输独立文件，接收端通过 File System Access API 边收边写，不聚合完整文件到内存；
  - **电脑 → 手机（反向通道）**：独立 `toss-reverse` 通道，支持按钮选择或直接拖拽到窗口即发；手机端优先通过 OPFS 流式暂存再触发浏览器下载到 `Download/`（Android 媒体扫描会自动将图片收入相册的 Download 相簿，其余文件留在下载目录），并提供防拦截的手动保存兜底按钮；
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

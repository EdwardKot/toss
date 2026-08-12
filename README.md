# Toss

Toss 是一个零安装、无账号的 Android 相册照片 → Mac 直传工具。

```text
Mac:     打开网页 → 选择保存位置 → 显示二维码
Android: 扫描二维码 → 选择照片 → 自动发送
```

照片通过 WebRTC DataChannel 在浏览器之间直接传输；Node.js 服务只托管网页并转发 WebRTC signaling，不保存或中转照片。

## 当前能力

- 中文极简电脑端与手机端；
- 一次选择多张照片；多张时最多 3 张独立并行，额外通道不可用时自动退回单通道；
- 接收端边收边写，不聚合完整照片到内存；
- 固定分块和 `bufferedAmount` backpressure；
- 每张照片固定使用一条可靠有序通道，不拆流；逐文件字节数检查、写盘完成回执；
- 随机短期二维码、单发送端会话和明确失败状态；
- 同名照片不覆盖，原文件保持不动并直接报错。

当前不包含账号、云存储、历史、图片处理、双向传输和 TURN 中继。

## 本地运行

需要 Node.js 22：

```bash
npm install
npm run build
npm start
```

访问 `http://127.0.0.1:3210`。本机地址属于浏览器安全上下文，可用于 Mac 本地开发；手机真机访问必须通过 HTTPS 域名。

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

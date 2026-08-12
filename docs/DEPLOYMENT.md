# Toss 自托管部署

推荐使用一个 HTTPS 域名和一个反向代理入口：

```text
toss.example.com → Caddy → Toss Node（127.0.0.1:3210）
```

Caddy 和 Node 只承载网页与 WebSocket signaling。WebRTC 建立后，照片正常情况下在 Android 与 Mac 浏览器之间直接传输。

## 1. 构建与启动

服务器安装 Node.js 22，在项目目录执行：

```bash
npm ci
npm test
npm prune --omit=dev
HOST=127.0.0.1 PORT=3210 PUBLIC_BASE_URL=https://toss.example.com npm start
```

`npm test` 会先在隔离目录运行测试，再生成不含测试脚本和 source map 的生产 `dist`。成功结束后，目录可直接部署。

`PUBLIC_BASE_URL` 固定二维码中的公开地址。它只接受协议和主机名，末尾保留 `/`，不要附加路径。

进程常驻方式沿用服务器已有的服务管理方式即可；Toss 不强制引入 Docker、PM2 或其他运行层。部署更新时执行 `npm ci`、`npm run build`，再重启进程。

## 2. Caddy

在现有 Caddyfile 中加入：

```caddy
toss.example.com {
    reverse_proxy 127.0.0.1:3210
}
```

Caddy 会代理普通 HTTP 和 WebSocket Upgrade。Toss 服务默认只监听回环地址，公网不直接暴露 Node 端口。

若 Node 与 Caddy 不在同一台主机，只把上游换为 Node 主机的固定局域网地址，例如：

```caddy
toss.example.com {
    reverse_proxy 192.168.1.50:3210
}
```

此时在 Node 主机上使用 `HOST=0.0.0.0`，并通过防火墙只允许反向代理主机访问对应端口。

## 3. Cloudflare（可选）

- 域名使用 Proxied（橙云）记录；
- SSL/TLS 使用 `Full (strict)`；
- 保持 WebSockets 开启；
- 不对 `/api/*`、`/ws` 或 `/s/*` 建立 Cache Everything 规则；
- 静态 `.js`、`.css`、`.svg` 可沿用 Cloudflare 默认缓存；
- 不使用会改写脚本加载顺序的 Rocket Loader。

Toss 内部已经把会话创建限制为每 10 秒最多 10 次。Cloudflare 仍建议增加一条针对 `/api/sessions` 的按 IP 限流规则，作为公网边缘的第一层保护。

## 4. 健康检查

```text
GET https://toss.example.com/api/health
```

正常返回：

```json
{"ok":true}
```

## 5. ICE 配置

默认只使用 Cloudflare 公共 STUN：

```text
stun:stun.cloudflare.com:3478
```

可用 `ICE_SERVERS_JSON` 覆盖，值必须是 `RTCPeerConnection` 接受的 JSON 数组。例如：

```bash
ICE_SERVERS_JSON='[{"urls":["stun:stun.cloudflare.com:3478"]}]'
```

当前不配置 TURN。部分严格 NAT、防火墙或企业网络可能无法直连；是否加入区域 TURN 必须依据真实失败率决定。

## 6. 发布后检查

1. Mac Chrome 打开部署域名并能选择目录；
2. 二维码必须以同一部署域名的 `/s/` 路径开头；
3. Android Chrome 扫码后显示“选择照片”；
4. 传一张小照片和一组真实原图；
5. 对比 Android 源文件大小与 Mac 文件大小；
6. 传输中关闭手机页面，Mac 不得显示成功，也不得留下半张照片；
7. 记录连接是否直连、传输耗时和浏览器版本。

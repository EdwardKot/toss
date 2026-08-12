export interface TossConfig {
  host: string;
  port: number;
  publicBaseUrl?: URL;
  iceServers: RTCIceServer[];
}

const DEFAULT_STUN_URL = "stun:stun.cloudflare.com:3478";

function parsePort(raw: string | undefined): number {
  if (!raw) {
    return 3210;
  }

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("PORT 必须是 0 到 65535 之间的整数");
  }
  return port;
}

function parsePublicBaseUrl(raw: string | undefined): URL | undefined {
  if (!raw) {
    return undefined;
  }

  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error("PUBLIC_BASE_URL 必须使用 http 或 https");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PUBLIC_BASE_URL 只能包含协议和主机名");
  }
  return url;
}

function parseIceServers(raw: string | undefined): RTCIceServer[] {
  if (!raw) {
    return [{ urls: [DEFAULT_STUN_URL] }];
  }

  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) {
    throw new Error("ICE_SERVERS_JSON 必须是数组");
  }

  return value as RTCIceServer[];
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): TossConfig {
  const publicBaseUrl = parsePublicBaseUrl(environment.PUBLIC_BASE_URL);
  return {
    host: environment.HOST?.trim() || "127.0.0.1",
    port: parsePort(environment.PORT),
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    iceServers: parseIceServers(environment.ICE_SERVERS_JSON),
  };
}

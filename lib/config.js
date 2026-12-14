// lib/config.js — 配置读写与投影（无 webSocket/apply 依赖）
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, parseTimeout } from "./proxy/errors.js";

export function configPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, "net-proxy.json");
}

export function defaults() {
  return {
    enabled: false,
    followSystem: false,
    protocol: "http",
    host: "127.0.0.1",
    port: 7890,
    timeout: DEFAULT_TIMEOUT_MS,
    username: "",
    password: "",
    noProxy: ["127.0.0.1", "localhost", "::1"],
    alpn: "http/1.1",
    h2Fallback: true,
    fallbackDirect: true,
    logEnabled: true,
    logPreviewBytes: 512,
  };
}

export function loadConfig(file = configPath()) {
  try {
    if (fs.existsSync(file)) {
      let raw = fs.readFileSync(file, "utf8");
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1); // 剥离 UTF-8 BOM
      const parsed = JSON.parse(raw);
      const merged = { ...defaults(), ...(parsed && typeof parsed === "object" ? parsed : {}) };
      // timeout 曾作为未校验的额外字段保存；升级后只修复它，不能顺带关闭代理。
      if (parseTimeout(merged.timeout) === null) {
        console.error(`[net-proxy] 配置 timeout 无效，已回退为 ${DEFAULT_TIMEOUT_MS}ms（请检查 ${file}）`);
        merged.timeout = DEFAULT_TIMEOUT_MS;
      }
      try {
        return toCfg(merged); // 读路径同样过校验：坏端口/协议在加载期拦截并回退默认，不留到每条请求才报错
      } catch (err) {
        console.error(`[net-proxy] 配置校验失败，已回退默认值（请检查 ${file}）: ${(err && err.message) || err}`);
        return defaults();
      }
    }
  } catch (err) {
    console.error(`[net-proxy] 读取配置失败 ${file}:`, err && err.message);
  }
  return defaults();
}

export function writeConfig(cfg, file = configPath()) {
  const merged = toCfg(cfg);
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
  fs.renameSync(tmp, file);
  return merged;
}

const VALID_PROTOCOLS = ["http", "socks5", "socks"];

// ALPN 策略（issue #13）。取值：
//   "http/1.1"（默认）只声明 http/1.1，与 undici ≤7 一致：ClientHello 里没有 h2 标记，
//            对「见 h2 就 RST」的代理出口最稳；也因为全程单连接，不被 h2 前置探测拖慢。
//   "h2"     声明 ["h2","http/1.1"]，对端可协商 h2（旧默认，直连且双方都支持时略省带宽）。
//   "off"    不发送 ALPN 扩展（等价 undici 8 从不声明 h2 的做法）。
const ALPN_POLICIES = ["http/1.1", "h2", "off"];

/** 校验并归一化 ALPN 策略；非法值抛错（读路径由 loadConfig 回退默认，写路径在保存时拦截）。 */
export function parseAlpn(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ALPN_POLICIES.includes(v) ? v : null;
}

function toCfg(value) {
  const merged = { ...defaults(), ...(value && typeof value === "object" ? value : {}) };
  // 写入前校验关键数值：脏配置（port/protocol）此前会静默落盘，到连接时才报错
  const port = Number(merged.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`net-proxy: invalid port: ${JSON.stringify(merged.port)}`);
  }
  const protocol = String(merged.protocol || "").toLowerCase();
  if (!VALID_PROTOCOLS.includes(protocol)) {
    throw new Error(`net-proxy: invalid protocol: ${JSON.stringify(merged.protocol)}`);
  }
  const timeout = parseTimeout(merged.timeout);
  if (timeout === null) {
    throw new Error(`net-proxy: timeout must be an integer from 1 to ${MAX_TIMEOUT_MS} milliseconds`);
  }
  const logPreviewBytes = Number(merged.logPreviewBytes);
  if (!Number.isInteger(logPreviewBytes) || logPreviewBytes < 0 || logPreviewBytes > 8192) {
    throw new Error(`net-proxy: invalid logPreviewBytes: ${JSON.stringify(merged.logPreviewBytes)}`);
  }
  const alpn = parseAlpn(merged.alpn);
  if (alpn === null) {
    throw new Error(`net-proxy: invalid alpn: ${JSON.stringify(merged.alpn)} (expect ${ALPN_POLICIES.join(" / ")})`);
  }
  return {
    ...merged,
    port,
    protocol,
    timeout,
    alpn,
    h2Fallback: merged.h2Fallback !== false,
    // 代理不可达时自动直连（issue #16）。默认开：宁可少代理，也不要整个宿主断网。
    fallbackDirect: merged.fallbackDirect !== false,
    logEnabled: Boolean(merged.logEnabled),
    logPreviewBytes,
  };
}

function toProxy(cfg) {
  return {
    protocol: cfg.protocol || "http",
    host: cfg.host || "127.0.0.1",
    port: cfg.port || 7890,
    timeout: parseTimeout(cfg.timeout) ?? DEFAULT_TIMEOUT_MS,
    username: cfg.username || undefined,
    password: cfg.password || undefined,
    noProxy: Array.isArray(cfg.noProxy) && cfg.noProxy.length ? cfg.noProxy : ["127.0.0.1", "localhost", "::1"],
    alpn: parseAlpn(cfg.alpn) ?? "http/1.1",
    h2Fallback: cfg.h2Fallback !== false,
  };
}

export { toCfg, toProxy };

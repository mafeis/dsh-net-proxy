// lib/probe.js — 代理连通性 + 延迟探测
//
// probeProxy(proxy, opts)：
//   1. TCP 连代理（测代理本身可达性 + TCP 延迟）
//   2. 经代理对目标发一个请求（测完整链路 + HTTP 状态）
//
// 返回 { ok, connectMs, totalMs, httpStatus, target, error? }
//   - ok:      代理可连且目标返回 <400
//   - connectMs: 到代理的 TCP 握手耗时
//   - totalMs:  整体耗时（含连接代理 + CONNECT/TLS + 请求 + 首包/响应）
//   - httpStatus: 目标 HTTP 状态码（-1 表示未获得）
import net from "node:net";
import { proxiedFetch } from "./proxy-fetch.js";

const DEFAULT_TARGET = "https://www.gstatic.com/generate_204";

/**
 * 只做 TCP 连代理（不请求目标）：代理本身还在不在监听。
 * 健康看护（lib/health.js）走这条，代价最低、也不受目标站点影响。
 * 连上即断开并返回耗时；失败抛底层错误（ECONNREFUSED 等）。
 */
export function probeTcp(proxy, { timeout = 1500, signal } = {}) {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(Object.assign(new Error("aborted"), { code: "ABORT_ERR", name: "AbortError" }));
    const sock = net.connect({ host: proxy.host, port: proxy.port });
    let settled = false;
    const done = (err, ms) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      try { sock.destroy(); } catch {}
      err ? reject(err) : resolve(ms);
    };
    const onAbort = () => done(Object.assign(new Error("aborted"), { code: "ABORT_ERR", name: "AbortError" }));
    const timer = setTimeout(() => done(Object.assign(new Error(`proxy TCP timeout after ${timeout}ms`), { code: "ETIMEDOUT" })), timeout);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    sock.once("connect", () => done(null, Math.round(performance.now() - t0)));
    sock.once("error", (e) => done(e));
  });
}

/** 对配置的代理做一次连通 + 延迟探测。 */
export async function probeProxy(proxy, { target = DEFAULT_TARGET, timeout = 15000, signal } = {}) {
  const res = { ok: false, target, connectMs: -1, totalMs: -1, httpStatus: -1 };
  const t0 = performance.now();
  try {
    // 1) TCP 到代理
    res.connectMs = await probeTcp(proxy, { timeout, signal });

    // 2) 经代理请求目标（ALPN 策略随 proxy 一并带入，探测实际会用的那条链路）
    const r = await proxiedFetch(target, { method: "GET", signal }, proxy, globalThis.fetch);
    res.httpStatus = r.status;
    res.totalMs = Math.round(performance.now() - t0);
    res.ok = res.httpStatus < 400;
    res.error = res.ok ? undefined : `target returned HTTP ${res.httpStatus}`;
  } catch (e) {
    res.totalMs = Math.round(performance.now() - t0);
    res.error = (e && e.message) || String(e);
    if (e && e.code === "ABORT_ERR") res.error = "aborted";
  }
  return res;
}

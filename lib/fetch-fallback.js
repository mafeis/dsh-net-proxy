// lib/fetch-fallback.js — 全局 fetch 包装器（含「代理不可达 → 当次直连」回退，issue #16）
//
// 背景：包装器装在进程级，宿主自己的模型/账号请求也走它。代理端口一断，这些请求全部
// ECONNREFUSED，整个 DSH 断网。回退把代价限制在「这一次请求」：
//   - 已知不可达（health.isDown()）→ 直接放行直连，零额外开销；
//   - 代理连接失败（ECONNECT_PROXY 等）→ 标记不可达、当次改用直连重试一次。
// 只有「连不上代理」才回退；代理活着但目标失败（ECONNECT_TARGET 4xx/5xx）照原样抛出，
// 否则代理回 407/502 会被静默直连掩盖成「一切正常」。
import { proxiedFetch } from "./proxy-fetch.js";
import { isProxyUnreachable } from "./health.js";

/**
 * 该请求能否安全重放：请求体是否还在。
 * ReadableStream / Node 流被上一次尝试吃掉；Request 输入在归一化时已被 arrayBuffer() 抽干。
 */
export function replayable(input, init) {
  const body = init && init.body;
  if (body != null) {
    if (typeof body === "string") return true;
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(body)) return true;
    if (typeof ArrayBuffer !== "undefined" && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) return true;
    if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return true;
    if (typeof Blob !== "undefined" && body instanceof Blob) return true;
    if (typeof FormData !== "undefined" && body instanceof FormData) return true;
    return false;
  }
  // Request 输入自带 body：proxiedFetch 会把它读成 Buffer，原对象已空，不能重放
  if (typeof Request !== "undefined" && input instanceof Request && input.body != null) return false;
  return true;
}

/**
 * 造一个包装器。调用方保证：proxyFor() 每次返回当前生效代理；health 共享同一实例。
 * @param opts.originalFetch 直连用的原始 fetch
 * @param opts.proxyFor () => 代理对象（null = 无代理，直接直连）
 * @param opts.health 可达性状态机（lib/health.js）
 * @param opts.begin 流量日志入口（可选）
 * @param opts.fallbackDirect false = 保持旧行为，失败就抛出
 */
export function createFetchWrapper({ originalFetch, proxyFor, health, begin, fallbackDirect = () => true, proxied = proxiedFetch }) {
  return function wrapper(input, init) {
    const proxy = proxyFor ? proxyFor() : null;
    if (!proxy) return originalFetch(input, init);
    const armed = Boolean(fallbackDirect());
    // 已知不可达：当次直接直连（重试也只会再失败一次）
    if (armed && health.isDown()) return originalFetch(input, init);
    return proxied(input, init, proxy, originalFetch, { begin })
      .catch(function (err) {
        if (!armed || !isProxyUnreachable(err)) throw err;
        health.markDown(err);
        // 请求体已发出的不能重放：如实报错，但下一次请求会自动直连
        if (!replayable(input, init)) throw err;
        return originalFetch(input, init);
      });
  };
}

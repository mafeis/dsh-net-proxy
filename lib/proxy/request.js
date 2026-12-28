// lib/proxy/request.js — proxiedFetch 入口：直连判定、请求头组装、https/http 协议分发、重定向跟随
import net from "node:net";
import { ProxyError, abortError, timeoutFor } from "./errors.js";
import { connectProxy, httpConnect, socksConnect } from "./conn.js";
import { sendViaSocket } from "./http11.js";
import { sendViaHttp2 } from "./http2.js";
import { tlsHandshake, shouldRetryWithoutH2 } from "./tls.js";
import { isNoProxy } from "./no-proxy.js";
import { createConnectionPool } from "./pool.js";

// 模块级连接池：HTTP/1.1 keep-alive，按“代理 + 目标 + 协议”复用 socket。
const pool = createConnectionPool();
export function disposeProxyPool() { pool.dispose(); }
function proxyPoolKey(proxy) {
  return `${proxy.protocol}|${proxy.username || ""}:${proxy.password || ""}@${proxy.host}:${proxy.port}`;
}

/**
 * @typedef {{protocol:string, host:string, port:number, username?:string, password?:string, noProxy?:string[], timeout?:number, alpn?:"http/1.1"|"h2"|"off", h2Fallback?:boolean}} NetProxyConfig
 * 代理配置契约。`protocol`：「http」/「socks5」/「socks」；`username`/`password` 可选；`noProxy` 命中直连；
 * `timeout`(ms) 可选，默认 60000；`alpn` 默认「http/1.1」，`h2Fallback`（默认开）控制 h2 握手被 RST 时是否降级重试。
 */

function directFetch(originalFetch, input, init) {
  return originalFetch(input, init);
}

/**
 * 编码请求体：string/Buffer/ArrayBuffer/TypedArray/URLSearchParams/Blob/FormData → Buffer；
 * Node 流（有 .pipe）原样透传（由 sendViaSocket/http2 负责管道写入）；
 * 其余类型（如 ReadableStream、普通对象）明确报错，避免 Buffer.from(obj) 产生错误结果。
 *
 * 返回 { data, contentType, previewable }：
 *   - contentType 是 body 类型对应的默认 Content-Type（对齐 WHATWG fetch：调用方已显式指定时不覆盖）；
 *   - previewable=false 的体（multipart、流）不进日志预览，避免把文件和表单字段写进日志。
 */
export async function encodeBody(body) {
  if (body == null) return { data: null, contentType: null, previewable: true };
  if (typeof body === "string") return { data: body, contentType: "text/plain;charset=UTF-8", previewable: true };
  if (Buffer.isBuffer(body)) return { data: body, contentType: null, previewable: true };
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return { data: body.toString(), contentType: "application/x-www-form-urlencoded;charset=UTF-8", previewable: true };
  }
  if (body instanceof ArrayBuffer) return { data: Buffer.from(body), contentType: null, previewable: true };
  if (ArrayBuffer.isView(body)) return { data: Buffer.from(body.buffer, body.byteOffset, body.byteLength), contentType: null, previewable: true };
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { data: Buffer.from(await body.arrayBuffer()), contentType: body.type || null, previewable: true };
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    // 用平台自己的编码器（与原生 fetch 同一套实现）生成 multipart 字节和 boundary：
    // 手拼 multipart 容易在中文文件名、重复字段名、二进制内容与换行上翻车。
    const r = new Response(body);
    return { data: Buffer.from(await r.arrayBuffer()), contentType: r.headers.get("content-type"), previewable: false };
  }
  if (typeof body.getReader === "function") {
    // ReadableStream 请求体：缓冲成字节再发送（只消费一次；直连路径不经这里，见 proxiedOnce 注释）。
    const ab = await new Response(body).arrayBuffer();
    return { data: Buffer.from(ab), contentType: null, previewable: false };
  }
  if (typeof body.pipe === "function") return { data: body, contentType: null, previewable: false };
  const name = (body && body.constructor && body.constructor.name) || typeof body;
  throw ProxyError("EBODY", `proxiedFetch: unsupported request body type: ${name}`);
}

/** 请求体字节数（仅用于日志上行统计；流/未知类型记 0）。 */
function bodyBytes(body) {
  if (body == null) return 0;
  if (Buffer.isBuffer(body)) return body.length;
  if (typeof body === "string") return Buffer.byteLength(body);
  return 0;
}

/** FormData 日志字节估算：只遍历各字段长度，不为统计把整个 multipart 再编码一遍（直连由原生 fetch 编码）。 */
function formDataBytes(body) {
  let n = 0;
  for (const [, value] of body.entries()) {
    if (typeof value === "string") n += Buffer.byteLength(value);
    else if (value && typeof value.size === "number") n += value.size;
    else n += Buffer.byteLength(String(value));
  }
  return n;
}

/**
 * 直连请求日志用的轻量描述：不消费一次性流，也不为大 FormData 做整包编码。
 * 返回 { bytes, preview }；preview=null 表示无体，Buffer.alloc(0) 表示有体但跳过预览。
 */
async function logBodyInfo(body) {
  if (body == null) return { bytes: 0, preview: null };
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    // 大 Blob 只读前缀供预览/完整体池，避免为了日志把整个上传体再读进内存
    const limit = 256 * 1024;
    try {
      const part = body.size > limit ? body.slice(0, limit) : body;
      const ab = await part.arrayBuffer();
      return { bytes: body.size, preview: Buffer.from(ab), total: body.size };
    } catch {
      return { bytes: body.size, preview: Buffer.alloc(0), total: body.size };
    }
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    return { bytes: formDataBytes(body), preview: Buffer.alloc(0) };
  }
  if (typeof body === "object" && (typeof body.pipe === "function" || typeof body.getReader === "function")) {
    return { bytes: 0, preview: Buffer.alloc(0) };
  }
  try {
    const all = await encodeBody(body);
    return { bytes: bodyBytes(all.data), preview: all.previewable && all.data != null ? all.data : Buffer.alloc(0) };
  } catch {
    return { bytes: 0, preview: null };
  }
}

async function proxiedOnce(url, init = {}, proxy, originalFetch, log) {
  const urlObj = new URL(url);
  const method = (init.method || "GET").toUpperCase();
  const signal = init.signal;
  const timeoutMs = timeoutFor(proxy);

  // 直连判定先于请求体编码（issue #17）：命中 noProxy 时 body 原样交给原生 fetch，
  // 由它按标准编码 FormData 等类型；这里只为日志估算字节/预览，编码失败不影响请求本身。
  const direct = isNoProxy(urlObj, proxy.noProxy);
  let enc = null;
  let entry = null;
  if (direct) {
    // 日志条目先开（关闭日志时 begin 返回 null）。只有确实要记日志才编码请求体：
    // 直连由原生 fetch 自己编码，插件这一遍只为预览与上行字节统计服务，关日志时纯属浪费。
    entry = log ? log.begin({ kind: "fetch", method, url }) : null;
    if (entry) {
      const info = await logBodyInfo(init.body);
      if (info.bytes) entry.addUp(info.bytes);
      if (info.preview != null) entry.setRequestPreview(info.preview, info.total);
    }
  } else {
    enc = await encodeBody(init.body);
    entry = log ? log.begin({ kind: "fetch", method, url }) : null;
  }
  const body = enc ? enc.data : null;

  // 流量日志：一条请求一条记录（含 noProxy 直连），body 流结束/取消/出错时收尾。
  if (entry && !direct) {
    if (enc && enc.previewable && body != null) entry.setRequestPreview(body);
    else if (body != null) entry.setRequestPreview(Buffer.alloc(0)); // 流式/多部分请求体不读，只计字节
  }

  if (direct) {
    if (entry) {
      try {
        const resp = await directFetch(originalFetch, url, init);
        entry.setResponse(resp.status);
        const cl = resp.headers ? Number(resp.headers.get("content-length")) : NaN;
        if (Number.isFinite(cl) && cl > 0) entry.addDown(cl);
        entry.finalize();
        return resp;
      } catch (e) {
        entry.finalize(e);
        throw e;
      }
    }
    return directFetch(originalFetch, url, init);
  }

  const targetHostRaw = urlObj.hostname; // IPv6 形如 [::1]
  const targetHost = targetHostRaw.startsWith("[") && targetHostRaw.endsWith("]") ? targetHostRaw.slice(1, -1) : targetHostRaw;
  const defaultPort = urlObj.protocol === "https:" ? 443 : 80;
  const targetPort = urlObj.port ? Number(urlObj.port) : defaultPort;
  // A1：Host 头默认端口省略；非默认才带 `:port`
  const hostHeader = targetPort === defaultPort ? targetHostRaw : `${targetHostRaw}:${targetPort}`;
  const isSocks = proxy.protocol === "socks5" || proxy.protocol === "socks";

  // 组装请求头：正确处理 Headers 实例（forEach 才能取到内部 slot 的值）
  const headers = {};
  {
    const src = init.headers;
    if (src != null && typeof src === "object") {
      // 统一小写键：后续移除 hop-by-hop、判断 Content-Type 不区分大小写都成立
      // （此前只删小写键，调用方传 "Host"/"Content-Length" 会盖掉计算值）。
      const put = (k, v) => {
        if (v == null) return;
        const key = String(k).toLowerCase();
        headers[key] = headers[key] === undefined ? String(v) : headers[key] + ", " + String(v);
      };
      if (typeof Headers !== "undefined" && src instanceof Headers) src.forEach((v, k) => put(k, v));
      else if (Array.isArray(src)) for (const [k, v] of src) put(k, v);
      else for (const k of Object.keys(src)) put(k, src[k]);
    }
  }
  // A4：尊重调用方显式 accept-encoding；未设置才默认 identity
  const declaredAE = headers["accept-encoding"];
  const requestClose = /(?:^|,)\s*close\s*(?:,|$)/.test(String(headers["connection"] || "").toLowerCase());
  // 移除 hop-by-hop；A5：host 一律以计算值为准
  ["proxy-connection", "keep-alive", "connection", "upgrade", "transfer-encoding", "host", "content-length", "accept-encoding"].forEach((h) => delete headers[h]);
  headers["accept-encoding"] = declaredAE != null && String(declaredAE).trim() !== "" ? String(declaredAE) : "identity";
  // 调用方没写 Content-Type 时补上 body 类型对应的默认值（multipart 没有 boundary 就解析不了）
  if (headers && enc && enc.contentType) {
    const hasCT = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (!hasCT) headers["content-type"] = enc.contentType;
  }

  // HTTPS 目标被拨隧道的地方；降级（去掉 h2 重握）时要再拨一条，故抽成函数。
  const tunnel = () => isSocks
    ? socksConnect(proxy, targetHost, targetPort, signal, timeoutMs)
    : httpConnect(proxy, targetHost, targetPort, signal, timeoutMs);
  if (urlObj.protocol !== "https:" && urlObj.protocol !== "http:") {
    const e = ProxyError("EPROTO", `unsupported protocol ${urlObj.protocol}`);
    if (entry) entry.finalize(e);
    throw e;
  }
  if (urlObj.protocol === "https:") {
    const key = `tls|${proxyPoolKey(proxy)}|${targetHost}:${targetPort}|${proxy.alpn || ""}`;
    // 本次尝试是否已经向连接写过请求字节；写过就不再重试（流式 body 已被消费，无法重放）
    let sent = false;
    const onBeforeSend = () => { sent = true; };
    const sendViaPlain = (sock, reuseKey) => {
      const path = urlObj.pathname + urlObj.search;
      const h = { Host: hostHeader, Connection: requestClose ? "close" : "keep-alive", ...headers };
      const head = `${method} ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`;
      return sendViaSocket(sock, url, head, body, {
        signal, timeoutMs, entry, onBeforeSend,
        onSocketDone: reuseKey ? (usable) => {
          if (usable && pool.release(reuseKey, sock)) return;
          try { sock.destroy(); } catch {}
        } : undefined,
      });
    };
    let outcome = null;
    let tlsSock = requestClose ? null : pool.acquire(key);
    if (!tlsSock) {
      let raw;
      try {
        raw = await tunnel();
        outcome = await tlsHandshake({
          targetHost,
          targetPort,
          isIP: net.isIP(targetHost) !== 0,
          proxy,
          alpn: proxy.alpn,
          h2Fallback: proxy.h2Fallback,
          signal,
          timeoutMs,
          raw,
          attempt: tunnel,
        });
      } catch (e) {
        if (entry) entry.finalize(e);
        throw e;
      }
      tlsSock = outcome.sock;
    }
    if (outcome && outcome.h2) {
      // C2：服务器协商出 HTTP/2 → 走 HTTP/2；否则回退 HTTP/1.1。
      // 调用本身不加 await：sendViaHttp2 在首个 await 之前同步建流，返回时 sent 已可信。
      try {
        return await sendViaHttp2(tlsSock, targetHost, targetPort, hostHeader, urlObj, method, headers, body, signal, { timeoutMs, entry, onBeforeSend });
      } catch (e) {
        // issue #13：h2 能得手却一上来就断（代理放行 ALPN 但砸 h2 会话）——请求头尚未发出时
        // 按 http/1.1 重来一次，避免 h2Fallback 只在握手阶段生效、会话阶段照样硬失败。
        if (!outcome.retried && !sent && shouldRetryWithoutH2("h2", e)) {
          try { tlsSock.destroy(); } catch {}
          try {
            const again = await tunnel();
            const plain = await tlsHandshake({
              targetHost, targetPort, isIP: net.isIP(targetHost) !== 0, proxy,
              alpn: "http/1.1", h2Fallback: false, signal, timeoutMs, raw: again, attempt: tunnel,
            });
            return sendViaPlain(plain.sock, requestClose ? null : key);
          } catch (e2) {
            if (entry) entry.finalize(e2);
            throw e2;
          }
        }
        throw e;
      }
    }
    return sendViaPlain(tlsSock, requestClose ? null : key);
  }

  // HTTP 目标：Host + 绝对 URL；HTTP 代理有凭据时补 Proxy-Authorization（A3）。
  // socks5 时先经隧道直连目标，改发 origin-form 且不带 Proxy-Authorization（认证已在握手中完成）。
  const httpKey = `${isSocks ? "socks" : "httpproxy"}|${proxyPoolKey(proxy)}|${targetHost}:${targetPort}`;
  const h = { Host: urlObj.host, Connection: requestClose ? "close" : "keep-alive", ...headers };
  let raw = requestClose ? null : pool.acquire(httpKey);
  if (!raw) {
    try {
      if (isSocks) {
        raw = await socksConnect(proxy, targetHost, targetPort, signal, timeoutMs);
      } else {
        const proxyAuth = (proxy.username || proxy.password)
          ? { "Proxy-Authorization": "Basic " + Buffer.from(`${proxy.username || ""}:${proxy.password || ""}`).toString("base64") } : {};
        Object.assign(h, proxyAuth);
        raw = await connectProxy(proxy, signal, timeoutMs);
      }
    } catch (e) {
      // 连接阶段失败（代理不可达/超时，最常见故障）：日志条目必须收尾，
      // 否则 live 记录只增不减，累计 2000 条后流量日志永久熔断。
      if (entry) entry.finalize(e);
      throw e;
    }
  }
  const onSocketDone = requestClose ? undefined : (usable) => {
    if (usable && pool.release(httpKey, raw)) return;
    try { raw.destroy(); } catch {}
  };
  if (isSocks) {
    const socksHead = `${method} ${urlObj.pathname}${urlObj.search} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`;
    return sendViaSocket(raw, url, socksHead, body, { signal, timeoutMs, entry, onSocketDone });
  }
  const absUrl = `${urlObj.protocol}//${urlObj.host}${urlObj.pathname}${urlObj.search}`;
  const httpHead = `${method} ${absUrl} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`;
  return sendViaSocket(raw, url, httpHead, body, { signal, timeoutMs, entry, onSocketDone });
}

// 外层：跟随 30x 重定向（最多 5 跳），对齐标准 fetch。log 为流量日志器（可选）。
export async function proxiedFetch(input, init = {}, proxy, originalFetch, log) {
  // 标准 fetch 的 input 可为 string / URL 实例 / Request 对象
  let url = typeof input === "string"
    ? input
    : (input instanceof URL ? input.href : (input && typeof input.url === "string" ? input.url : null));
  if (!url) throw new Error("proxiedFetch: invalid input");
  let cur = { ...(init || {}) };
  // 标准 fetch 契约：input 为 Request 对象时，init 未覆盖的字段继承自 Request
  // （method/headers/body/signal）。此前只继承 method，导致 headers/body/signal
  // 被静默丢弃——该包装替换了整个进程的 fetch，丢失不可见。
  if (input && typeof input === "object" && !(input instanceof URL) && typeof input.url === "string") {
    if (!cur.method && input.method) cur.method = input.method;
    if (cur.headers == null && input.headers != null) cur.headers = input.headers;
    if (cur.body == null && input.body != null) {
      // Request.body 是一次性 ReadableStream；先缓冲成 Buffer，便于重定向/回退重放
      cur.body = Buffer.from(await input.arrayBuffer());
    }
    if (cur.signal == null && input.signal != null) cur.signal = input.signal;
  }
  for (let i = 0; i < 6; i++) {
    try {
      const resp = await proxiedOnce(url, cur, proxy, originalFetch, log);
      const st = resp.status;
      if (st === 301 || st === 302 || st === 303 || st === 307 || st === 308) {
        const loc = resp.headers ? resp.headers.get("location") : null;
        if (loc) {
          const next = new URL(loc, url).href;
          const curMethod = (cur.method || "GET").toUpperCase();
          const toGet = st === 303 || ((st === 301 || st === 302) && curMethod !== "HEAD");
          cur = { ...cur, method: toGet ? "GET" : curMethod };
          if (toGet) delete cur.body;
          // 对齐标准 fetch：跨源重定向时剥掉 Authorization，避免凭据泄漏给跳转目标
          try {
            if (cur.headers && new URL(next).origin !== new URL(url).origin) {
              const h = new Headers(cur.headers);
              h.delete("authorization");
              cur = { ...cur, headers: h };
            }
          } catch {}
          try { if (resp.body && resp.body.cancel) await resp.body.cancel(); } catch {}
          url = next;
          continue;
        }
      }
      return resp;
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      throw e;
    }
  }
  throw ProxyError("EREDIRECT", "proxiedFetch: too many redirects");
}

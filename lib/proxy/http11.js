// lib/proxy/http11.js — 经已建立 socket 的 HTTP/1.1 请求：读状态行+响应头，流式响应体（chunked/content-length + 解压）
import { ProxyError, abortError } from "./errors.js";
import { parseStatusLine } from "./parse.js";
import { ByteStream } from "./conn.js";
import { makeBodyController } from "./body.js";

export const MAX_HEADERS = 256; // 响应头数量上限
export const MAX_CHUNK = 64 * 1024 * 1024; // 单个 chunk 上限 64MB（防恶意超大 size）

/** 发送 HTTP/1.1 请求并返回流式 Response（解压 + 无 body 短路）。entry 为流量日志句柄（可选）。 */
function allowsKeepAlive(statusLine, hdrs) {
  const raw = hdrs.connection;
  const conn = (Array.isArray(raw) ? raw.join(",") : raw || "").toLowerCase();
  if (/(?:^|,)\s*close\s*(?:,|$)/.test(conn)) return false;
  const m = /^HTTP\/(\d+\.\d+)/.exec(statusLine);
  if (!m) return false;
  if (m[1] === "1.1") return true;
  return /(?:^|,)\s*keep-alive\s*(?:,|$)/.test(conn);
}

export async function sendViaSocket(sock, url, head, body, { signal, timeoutMs, entry, onBeforeSend, onSocketDone } = {}) {
  // body 已由 request.js 归一化：Buffer / string / Node 流（pipe） / null
  const isStream = body != null && typeof body.pipe === "function";
  let headStr = head;
  if (isStream && !/content-length:/i.test(head) && !/transfer-encoding:/i.test(head)) {
    // RFC 7230：请求体不能以连接关闭定界（那只适用于响应），
    // 无 Content-Length 的流式请求体必须用 chunked 编码。
    headStr = head.replace(/\r\n\r\n$/, "\r\nTransfer-Encoding: chunked\r\n\r\n");
  }
  let reqPacket = Buffer.from(headStr, "latin1");
  if (body != null && !isStream) {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const withCl = /content-length:/i.test(headStr)
      ? headStr
      : headStr.replace(/\r\n\r\n$/, `\r\nContent-Length: ${b.length}\r\n\r\n`);
    reqPacket = Buffer.concat([Buffer.from(withCl, "latin1"), b]);
  }
  const stream = new ByteStream(sock, timeoutMs);
  // 调用方给了 onSocketDone 就由它接管 socket 的最终释放（可能放回连接池）；
  // 否则维持旧行为：读完即 destroy。
  let socketFinished = false;
  const finishSocket = (reusable) => {
    if (socketFinished) return;
    socketFinished = true;
    if (onSocketDone) { try { onSocketDone(Boolean(reusable)); } catch {} }
    else { try { sock.destroy(); } catch {} }
  };

  // abort 监听器跟随整个响应生命周期（头 + body）：此前在头解析完就移除，
  // 导致 body 读取期间 abort 是静默 no-op、body 无法取消。
  let detachAbort = () => {};
  if (signal) {
    const onAbort = () => {
      try { sock.destroy(); } catch {}
      stream.error = abortError();
      stream.ended = true;
      stream._flush();
    };
    if (signal.aborted) { try { sock.destroy(); } catch {} if (entry) entry.finalize(abortError()); throw abortError(); }
    signal.addEventListener("abort", onAbort, { once: true });
    detachAbort = () => signal.removeEventListener("abort", onAbort);
  }

  sock.write(reqPacket);
  if (onBeforeSend) onBeforeSend();
  if (entry) entry.addUp(reqPacket.length);
  if (isStream) {
    // chunked 编码器：data → "<hex len>\r\n<data>\r\n"，end → "0\r\n\r\n"
    body.on("data", (c) => {
      const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
      const frame = Buffer.concat([Buffer.from(chunk.length.toString(16) + "\r\n", "latin1"), chunk, Buffer.from("\r\n", "latin1")]);
      if (entry) entry.addUp(frame.length);
      sock.write(frame);
    });
    body.on("end", () => { try { sock.write("0\r\n\r\n"); } catch {} });
    body.on("error", () => { try { sock.destroy(); } catch {} });
  }

  {
    // 读状态行 + 头（单泵）。头阶段失败（断流/超时）同样要收尾日志条目再上抛。
    let statusLine;
    const headerLines = [];
    try {
      statusLine = await stream.readLine();
      let n = 0;
      for (;;) {
        const line = await stream.readLine();
        if (line === "") break;
        headerLines.push(line);
        if (++n > MAX_HEADERS) { try { sock.destroy(); } catch {} throw ProxyError("EHEADER", "too many response headers"); }
      }
    } catch (e) {
      if (entry) entry.finalize(e);
      try { stream.detach(); } catch {}
      finishSocket(false);
      throw e;
    }

    const status = parseStatusLine(statusLine);
    // 同名头字段累积为数组：用对象收尾会把多个 set-cookie 覆盖成最后一个，
    // 再用 new Headers() 拼回也会被合并成一条（Set-Cookie 是少数按出现次数
    // 迭代、不能逗号合并的头），fetch 侧因此丢失 Cookie。
    const hdrs = {};
    for (const line of headerLines) {
      const ci = line.indexOf(":");
      if (ci === -1) continue;
      const k = line.slice(0, ci).trim().toLowerCase();
      if (!k) continue;
      const v = line.slice(ci + 1).trim();
      const cur = hdrs[k];
      if (cur === undefined) hdrs[k] = v;
      else if (Array.isArray(cur)) cur.push(v);
      else hdrs[k] = [cur, v];
    }
    // Headers 构造器接受数组即按「多次 append」处理，保留重复字段
    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(hdrs)) {
      if (Array.isArray(v)) for (const x of v) respHeaders.append(k, x);
      else respHeaders.append(k, v);
    }
    // 响应头（状态行 + 头行，含各自 CRLF）也是下行流量的一部分
    if (entry) {
      entry.addDown(statusLine.length + 2 + headerLines.reduce((a, l) => a + l.length + 2, 0));
      entry.setResponse(status);
    }

    // ── 流式响应体：逐块 enqueue；若 gzip/br/deflate 则流式解压 ──
    // 多值时取最后一项（HTTP 规定末值优先）
    const pickLast = (v) => (Array.isArray(v) ? v[v.length - 1] : v) || "";
    const ce = pickLast(hdrs["content-encoding"]).toLowerCase();
    const doDecode = ce === "gzip" || ce === "deflate" || ce === "br";
    // 解压会删掉 content-length 响应头，但线缆定界仍要按原始 Content-Length 读
    const wireContentLength = pickLast(hdrs["content-length"]).trim();
    const hasWireContentLength = /^\d+$/.test(wireContentLength);
    const emptyByLength = !pickLast(hdrs["transfer-encoding"]).toLowerCase().includes("chunked")
      && wireContentLength === "0";
    const requestClose = /(?:^|\r\n)connection:\s*close\s*(?:\r\n|$)/i.test(headStr);
    const keepAlive = Boolean(onSocketDone) && !requestClose && allowsKeepAlive(statusLine, hdrs);
    // A2：本地解压后 content-length 不再匹配 → 移除；content-encoding 保留(兼容 fetch 语义)
    if (doDecode) { delete hdrs["content-length"]; respHeaders.delete("content-length"); }

    const reqMethod = head.split(" ")[0].toUpperCase();
    if (status === 204 || status === 205 || status === 304 || reqMethod === "HEAD" || emptyByLength) {
      // 无 body 状态码：标准 fetch 返回空 Response，及早关闭连接不再读 body
      detachAbort();
      stream.detach();
      finishSocket(keepAlive);
      const sm = statusLine.match(/^HTTP\/\d\.\d \d{3}(?: (.+))?$/);
      const emptyResp = new Response(null, { status, statusText: (sm && sm[1] ? sm[1] : "").trim(), headers: respHeaders });
      Object.defineProperty(emptyResp, "url", { value: url });
      if (entry) entry.finalize();
      return emptyResp;
    }

    const streamBody = new ReadableStream({
      start(controller) {
        (async () => {
          const sink = makeBodyController(controller, ce, entry ? { onPlain: (c) => entry.addPlain(c) } : null);
          let reusable = false;
          try {
            const te = pickLast(hdrs["transfer-encoding"]).toLowerCase();
            let readComplete = false;
            if (te.includes("chunked")) {
              for (;;) {
                const line = await stream.readLine();
                const size = parseInt(line.trim().split(";")[0], 16);
                if (size === 0) { for (;;) { const t = await stream.readLine(); if (t === "") break; } readComplete = true; break; } // 终止块：吃掉 trailer
                // 非法 size（截断/中间设备损坏）必须报错：静默当结束会把残缺 body 当完整响应交付
                if (!Number.isFinite(size) || size < 0) { try { sock.destroy(); } catch {} throw ProxyError("ECHUNK", "bad response chunk size"); }
                if (size > MAX_CHUNK) { try { sock.destroy(); } catch {} throw ProxyError("ECHUNK", "chunk too large"); }
                const chunk = await stream.readExactly(size);
                // 短读会让后续字节被当成下一个 chunk 的 size 行，整条流从此错位
                // （SSE 事件被切开又插入 → malformed JSON）。宁可显式失败，不可静默交付坏数据。
                if (chunk.length !== size) {
                  try { sock.destroy(); } catch {}
                  throw ProxyError("ECHUNK", `short response chunk: got ${chunk.length} of ${size} bytes`);
                }
                if (entry) entry.addDown(chunk.length + size.toString(16).length + 4); // 数据 + 帧开销（hex行+CRLF×2）
                await sink.write(chunk);
                await stream.readLine(); // 尾部 CRLF
              }
            } else {
              const hasCl = hasWireContentLength;
              let rem = hasCl ? Number(wireContentLength) : -1;
              for (;;) {
                const d = await stream.nextData();
                if (d === null) {
                  // 声明了 Content-Length 却提前断流：不能把截断的 body 静默当作
                  // 完整响应（标准 fetch 会报错），否则数据损坏不可察觉。
                  if (rem > 0) throw ProxyError("ERESP_END", `response body ended early: ${rem} of ${hasCl ? Number(hdrs["content-length"]) : "?"} bytes missing`);
                  break;
                }
                let toPush = d;
                if (rem >= 0) {
                  if (d.length >= rem) { toPush = d.subarray(0, rem); rem = 0; } else rem -= d.length;
                }
                if (entry) entry.addDown(toPush.length);
                await sink.write(toPush);
                if (rem === 0) break;
              }
              if (rem === 0) readComplete = true;
            }
            await sink.finish();
            reusable = keepAlive && readComplete;
            if (entry) entry.finalize();
          } catch (e) {
            sink.destroy();
            if (entry) entry.finalize(e);
            try { controller.error(e); } catch {}
          } finally {
            detachAbort();
            try { stream.detach(); } catch {}
            finishSocket(reusable);
          }
        })();
      },
      // 消费方放弃 body（resp.body.cancel()）→ 销毁 socket、终止泵，
      // 不再占用代理连接直到服务端关流。
      cancel() {
        detachAbort();
        if (entry) entry.finalize(new Error("body cancelled by consumer"));
        stream.error = stream.error || abortError();
        stream.ended = true;
        stream._flush();
        // 不在这里 detach：让泵的 finally 在 socket 销毁后自行摘监听（否则挂起的 readLine 永远等不到唤醒）
        finishSocket(false);
      },
    });

    const m = statusLine.match(/^HTTP\/\d\.\d \d{3}(?: (.+))?$/);
    const statusText = (m && m[1] ? m[1] : "").trim();
    const response = new Response(streamBody, { status, statusText, headers: respHeaders });
    Object.defineProperty(response, "url", { value: url });
    return response;
  }
}

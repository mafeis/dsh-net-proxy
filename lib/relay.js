// lib/relay.js — 本地回环 HTTP 代理中继（127.0.0.1 随机端口）
//
// 用途（两个）：
//   1) 可观测性：harness 的 web_fetch 走 @deepseek-ai/dsh-http-proxy 的 undici
//      ProxyAgent，流量完全不经过插件代码。把 harness 层的代理指向本中继后，
//      web_fetch 的每条请求都过插件之手：CONNECT 隧道记录目标与双向字节（TLS
//      内容加密不可见，如实标注）；明文 http 记录完整请求行/头/响应与体预览。
//   2) 协议桥接：dsh-http-proxy 只接受 http: 代理 URL。中继把 CONNECT/明文请求
//      桥接到真正的上游代理（HTTP 或 SOCKS5），使 SOCKS5 配置也能覆盖 web_fetch。
//
// 安全与语义边界：
//   - 只监听 127.0.0.1，插件停用/卸载即关闭；与用户自建回环代理同级（无鉴权）。
//   - 响应一律以 Connection: close 收尾（每个请求一条客户端连接，实现简单且
//     undici 会正确服从），上游侧按 CL/chunked/EOF 精确切分后透传。
//   - 纯字节转发不改写业务头（除连接管理与代理鉴权外），不缓存、不落盘。
import net from "node:net";
import { ByteStream, connectDirect, connectProxy, httpConnect, socksConnect } from "./proxy/conn.js";
import { ProxyError } from "./proxy/errors.js";
import { MAX_HEADERS } from "./proxy/http11.js";
import { isProxyUnreachable } from "./health.js";

const MAX_RELAY_BODY = 1024 * 1024; // 明文转发时缓冲的请求体上限（1MB；web_fetch 请求体都很小，超限拒发防内存被大请求拖垮）
const HEAD_IDLE_MS = 30000;              // 头读取阶段空闲超时（隧道建立后不再限时）

function writeSimple(sock, code, text) {
  const reason = { 400: "Bad Request", 502: "Bad Gateway", 507: "Proxy Disabled" }[code] || "Error";
  try { sock.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {}
  void text;
}

// 值可以是字符串或数组：数组逐项各成一行（同名头字段不合并，如多个 set-cookie）。
// 收尾一个 CRLF，调用方再补一个空行才是完整头块。
function headerLines(h) {
  const out = [];
  for (const [k, v] of Object.entries(h)) {
    if (Array.isArray(v)) for (const x of v) out.push(`${k}: ${x}`);
    else out.push(`${k}: ${v}`);
  }
  return out.join("\r\n") + "\r\n";
}

// 读头字段并按名累积：同名多值 → 数组（保持出现顺序），其余为字符串。
// 头字段名大小写不敏感，统一小写键。
// 同时返回读入的原始字节数 bytes（各行长度 + CRLF，含终止空行），
// 供流量统计直接使用，避免另按字段重新拼算而与实际漂移。
async function readHeaderFields(rs) {
  const h = {};
  let bytes = 0;
  for (let n = 0; ; n++) {
    if (n > MAX_HEADERS) throw ProxyError("EHEADER", "too many headers");
    const line = await rs.readLine();
    bytes += line.length + 2;
    if (line === "") break;
    const ci = line.indexOf(":");
    if (ci === -1) continue;
    const k = line.slice(0, ci).trim().toLowerCase();
    if (!k) continue;
    const v = line.slice(ci + 1).trim();
    const cur = h[k];
    if (cur === undefined) h[k] = v;
    else if (Array.isArray(cur)) cur.push(v);
    else h[k] = [cur, v];
  }
  return { headers: h, bytes };
}

// 同名头字段多值时取末值（HTTP 的「合并即末值优先」语义）
function pickLast(v) {
  return (Array.isArray(v) ? v[v.length - 1] : v) || "";
}

function stripHop(h) {
  const out = { ...h };
  delete out["proxy-connection"];
  delete out["proxy-authorization"];
  delete out["keep-alive"];
  delete out["te"];      // 逐跳：只在本跳生效，透传给上游/客户端无意义
  delete out["trailer"]; // 逐跳：与分块 trailer 配套，本跳已自行收尾
  out["connection"] = "close";
  return out;
}

/** 双向转发并计数（onBytes 口径：from → to 方向的字节数）。 */
function pipeCount(from, to, onBytes) {
  from.on("data", (c) => {
    if (onBytes) onBytes(c.length);
    if (!to.write(c)) from.pause();
  });
  to.on("drain", () => from.resume());
  const kill = () => { try { from.destroy(); } catch {} try { to.destroy(); } catch {} };
  from.once("end", () => { try { to.end(); } catch {} });
  from.once("error", kill);
  to.once("error", kill);
  from.once("close", kill);
  to.once("close", kill);
}

/**
 * 创建本地中继。
 * @param opts.log      流量日志器（可选；createTrafficLog 实例）
 * @param opts.getProxy 每条连接实时取当前生效代理（toProxy 形状或 null=停用）
 * @param opts.timeoutMs 上游握手/连接超时
 */
export function createRelay({ log, getProxy, timeoutMs = 60000, report, health: healthIn = null, fallbackDirect = null } = {}) {
  let server = null;
  let listening = false;
  let port = null;
  const conns = new Set();

  const isSocks = (p) => p && (p.protocol === "socks5" || p.protocol === "socks");
  const tunnelVia = (p, host, portNum) =>
    isSocks(p) ? socksConnect(p, host, portNum, null, timeoutMs) : httpConnect(p, host, portNum, null, timeoutMs);

  // ── 自动直连回退（issue #16）──
  // 上层（web_fetch 的 undici / 第三方 EnvHttpProxyAgent）会把本中继地址缓存住，
  // 代理死后仅靠卸载 harness 策略救不回来（实测仍打到这里并收到 502）。
  // 因此把回退坐实在中继内：代理不可达就自己连目标，调用方无感。
  // health / fallbackDirect 由 index.js 注入；都不给时行为与旧版一致（失败即 502）。
  const health = healthIn;
  const fallbackOn = fallbackDirect;
  const allowFallback = () => Boolean(health && fallbackOn && fallbackOn());
  const directNow = () => allowFallback() && health.isDown();

  /**
   * 拿到「去目标」的上游 socket。direct=true 表示没走代理（直连），
   * 调用方据此选请求行形态（直连必须 origin-form，代理才是 absolute-form）。
   */
  async function upstreamFor(p, host, portNum, plain = false) {
    if (directNow()) return { sock: await connectDirect(host, portNum, null, timeoutMs), direct: true };
    try {
      // 明文请求走 HTTP 代理时不必开隧道（直接连代理、保留 absolute-form）；SOCKS5 只能隧道
      const sock = plain && !isSocks(p) ? await connectProxy(p, null, timeoutMs) : await tunnelVia(p, host, portNum);
      return { sock, direct: false };
    } catch (e) {
      if (!allowFallback() || !isProxyUnreachable(e)) throw e;
      health.markDown(e); // 记录不可达，后续连接不再先撞一次墙
      return { sock: await connectDirect(host, portNum, null, timeoutMs), direct: true };
    }
  }

  // ── CONNECT 隧道（https 目标；TLS 内容不可见，只记目标与字节数）──
  async function handleConnect(csock, firstLine, stream, headTimer) {
    const m = /^CONNECT\s+([^\s]+)\s+HTTP\/\d/i.exec(firstLine);
    const target = m ? m[1] : "";
    const entry = log ? log.begin({ kind: "relay-tunnel", method: "CONNECT", url: `connect://${target}` }) : null;
    try {
      let up = Buffer.byteLength(firstLine, "latin1") + 2;
      for (let n = 0; ; n++) {
        if (n > MAX_HEADERS) throw ProxyError("EHEADER", "too many CONNECT request headers");
        const line = await stream.readLine();
        up += line.length + 2;
        if (line === "") break;
      }
      if (headTimer) clearTimeout(headTimer); // 头阶段结束：隧道可长期静默，不再限时
      const ci = target.lastIndexOf(":");
      if (!target || ci === -1) throw ProxyError("EPROTO", `bad CONNECT target: ${target}`);
      const host = target.slice(0, ci).replace(/^\[|\]$/g, "");
      const portNum = Number(target.slice(ci + 1));
      const p = getProxy();
      if (!p) { writeSimple(csock, 507); if (entry) entry.finalize(new Error("proxy disabled")); return; }
      if (entry) entry.addUp(up);
      let upstream;
      try {
        upstream = (await upstreamFor(p, host, portNum)).sock;
      } catch (e) {
        writeSimple(csock, 502);
        if (entry) entry.finalize(e);
        return;
      }
      const ok = "HTTP/1.1 200 Connection established\r\n\r\n";
      csock.write(ok);
      if (entry) {
        entry.addDown(Buffer.byteLength(ok));
        entry.setResponse(200);
        entry.setRequestPreview(Buffer.from(`<TLS 隧道 ${target}：内容加密，仅计流量>`));
      }
      pipeCount(csock, upstream, (n) => entry && entry.addUp(n));
      pipeCount(upstream, csock, (n) => entry && entry.addDown(n));
      // 任一侧关闭 → 收尾（双向都已 pipeCount，close 事件互毁）
      const done = () => { if (entry) entry.finalize(); };
      csock.once("close", done);
      upstream.once("close", done);
    } catch (e) {
      writeSimple(csock, 502);
      if (entry) entry.finalize(e);
    }
  }

  // ── 明文 http（absolute-form）：完整记录请求/响应与体预览 ──
  async function handleHttp(csock, firstLine, stream, headTimer) {
    const m = /^([A-Z]+)\s+(\S+)\s+HTTP\/\d/i.exec(firstLine);
    const method = m ? m[1].toUpperCase() : "GET";
    const rawUrl = m ? m[2] : "";
    const entry = log ? log.begin({ kind: "relay-http", method, url: rawUrl }) : null;
    let up2 = null;
    // 客户端提前断开 → 摧毁上游，让本协程从任何 await 点立刻醒来收尾
    //（否则 writeChunk 的 await drain 永不兑现，上游连接与日志 live 记录双双泄漏）。
    // 须定义在 try 外：catch 分支也要用它解绑监听器。
    let gone = false;
    const onGone = () => { gone = true; try { up2.destroy(); } catch {} };
    try {
      if (!m || !/^[a-z]+:\/\//i.test(rawUrl)) throw ProxyError("EPROTO", `relay expects absolute-form request, got: ${firstLine.slice(0, 120)}`);
      const u = new URL(rawUrl);
      const { headers, bytes: headBytes } = await readHeaderFields(stream);
      let up = Buffer.byteLength(firstLine, "latin1") + 2 + headBytes;
      if (headTimer) clearTimeout(headTimer); // 头阶段结束
      // 请求体：CL 或 chunked；缓冲上限 MAX_RELAY_BODY（web_fetch 的请求体都很小）
      // （多值时取末值）
      let reqBody = null;
      const te = (pickLast(headers["transfer-encoding"])).toLowerCase();
      const cl = Number(pickLast(headers["content-length"]));
      if (te.includes("chunked")) {
        const parts = [];
        let total = 0;
        for (;;) {
          const sizeLine = await stream.readLine();
          const size = parseInt(sizeLine.trim().split(";")[0], 16);
          if (!Number.isFinite(size) || size < 0) throw ProxyError("ECHUNK", "bad chunk size");
          if (size === 0) { for (;;) { const t = await stream.readLine(); if (t === "") break; } break; }
          total += size;
          if (total > MAX_RELAY_BODY) throw ProxyError("EBODY", "relay request body too large");
          const chunk = await stream.readExactly(size);
          // 短读后剩下的字节会被当成下一个 size 行，请求体从此错位；显式失败优于静默坏数据。
          if (chunk.length !== size) throw ProxyError("ECHUNK", `short request chunk: got ${chunk.length} of ${size} bytes`);
          parts.push(chunk);
          await stream.readLine();
          if (entry) entry.addUp(size + size.toString(16).length + 4);
        }
        reqBody = Buffer.concat(parts);
      } else if (Number.isFinite(cl) && cl > 0) {
        if (cl > MAX_RELAY_BODY) throw ProxyError("EBODY", "relay request body too large");
        reqBody = await stream.readExactly(cl);
        if (reqBody.length !== cl) throw ProxyError("ERESP_END", `short request body: got ${reqBody.length} of ${cl} bytes`);
        if (entry) entry.addUp(cl);
      }
      if (entry) {
        entry.addUp(up);
        if (reqBody) entry.setRequestPreview(reqBody);
      }
      const p = getProxy();
      if (!p) { writeSimple(csock, 507); if (entry) entry.finalize(new Error("proxy disabled")); return; }
      const portNum = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
      const conn = await upstreamFor(p, u.hostname.replace(/^\[|\]$/g, ""), portNum, true);
      up2 = conn.sock;
      let reqHead;
      if (conn.direct || isSocks(p)) {
        // 直连目标（SOCKS5 隧道或代理不可达回退）：请求行必须 origin-form，剥代理相关头
        reqHead = `${method} ${u.pathname}${u.search} HTTP/1.1\r\n` + headerLines(stripHop({ ...headers, host: headers.host || u.host })) + "\r\n";
      } else {
        // 经 HTTP 代理：absolute-form 原样保留，补凭据与 close 语义
        const h2 = stripHop(headers);
        if (p.username || p.password) h2["proxy-authorization"] = "Basic " + Buffer.from(`${p.username || ""}:${p.password || ""}`).toString("base64");
        if (!h2["host"]) h2["host"] = u.host;
        reqHead = `${firstLine}\r\n` + headerLines(h2) + "\r\n";
      }
      up2.write(reqHead);
      if (entry) entry.addUp(Buffer.byteLength(reqHead, "latin1"));
      if (reqBody) { up2.write(reqBody); if (entry) entry.addUp(reqBody.length); }

      // 读上游响应（状态行+头），透传给客户端（Connection: close 语义）
      const rs = new ByteStream(up2);
      const statusLine = await rs.readLine();
      const sm = /^HTTP\/\d\.\d (\d{3})/.exec(statusLine);
      const status = sm ? Number(sm[1]) : 0;
      const { headers: rhdrs } = await readHeaderFields(rs);
      // 头块必须以一整行空行终止（issue #9：只补单个 CRLF 时头字段与响应体相连，
      // curl 报「Header without colon」、web_fetch 报 fetch failed）。headerLines()
      // 自身已收尾一个 CRLF，故这里再补一个 —— 整个 outHead 的末尾即 CRLFCRLF。
      const outHead = `${statusLine}\r\n` + headerLines(rhdrs) + "\r\n";
      csock.write(outHead);
      // 下行头口径：我方实际写出的头字节数（重写后可能与上游略有出入，按实际计）
      if (entry) {
        entry.addDown(Buffer.byteLength(outHead, "latin1"));
        entry.setResponse(status || 502);
      }

      // 无消息体的响应（1xx/204/304，以及 HEAD 请求）：头之后直接结束，
      // 不按 CL/chunked/EOF 去读体，否则会挂到上游关流为止并误报截断。
      const noBody = (status >= 100 && status < 200) || status === 204 || status === 304 || method === "HEAD";
      if (noBody) {
        if (entry) entry.finalize();
        try { csock.end(); } catch {}
        try { up2.destroy(); } catch {}
        return;
      }

      // 响应体：按上游的 CL/chunked/EOF 定界透传，逐块计数与预览
      const rte = pickLast(rhdrs["transfer-encoding"]).toLowerCase();
      const rcl = Number(pickLast(rhdrs["content-length"]));
      csock.once("close", onGone);
      csock.once("error", onGone);
      const writeChunk = async (buf) => {
        if (gone) throw ProxyError("ECLIENT_GONE", "client closed during response");
        if (entry) entry.addDown(buf.length);
        if (!csock.write(buf)) {
          // 背压等待：客户端断开时 socket destroy 不发 drain，须与 close/error 竞速兜底，
          // 否则本协程与日志条目永久挂起（live 记录泄漏 → 2000 条熔断）。
          await new Promise((res) => {
            const done = () => { csock.removeListener("close", done); csock.removeListener("error", done); res(); };
            csock.once("close", done);
            csock.once("error", done);
            csock.once("drain", done);
          });
        }
      };
      if (rte.includes("chunked")) {
        for (;;) {
          const sizeLine = await rs.readLine();
          const size = parseInt(sizeLine.trim().split(";")[0], 16);
          if (!Number.isFinite(size) || size < 0) throw ProxyError("ECHUNK", "bad response chunk size");
          if (size === 0) {
            await writeChunk(Buffer.from("0\r\n\r\n", "latin1"));
            for (;;) { const t = await rs.readLine(); if (t === "") break; }
            break;
          }
          const chunk = await rs.readExactly(size);
          // 同 http11：短读会让 size 行与数据错位，必须显式失败而不是转发坏帧。
          if (chunk.length !== size) throw ProxyError("ECHUNK", `short response chunk: got ${chunk.length} of ${size} bytes`);
          await rs.readLine();
          const frame = Buffer.concat([
            Buffer.from(size.toString(16) + "\r\n", "latin1"), chunk, Buffer.from("\r\n", "latin1"),
          ]);
          if (entry) entry.addPlain(chunk);
          await writeChunk(frame);
        }
      } else if (Number.isFinite(rcl) && rcl > 0) {
        let rem = rcl;
        let first = true;
        while (rem > 0) {
          const d = await rs.nextData();
          if (d === null) throw ProxyError("ERESP_END", `upstream body ended early (${rem} bytes missing)`);
          const take = d.length > rem ? d.subarray(0, rem) : d;
          if (first && entry) { entry.addPlain(take); first = false; }
          rem -= take.length;
          await writeChunk(take);
        }
      } else {
        // EOF 定界（HTTP/1.0 或无 CL 无 TE）：读到上游关流
        let first = true;
        for (;;) {
          const d = await rs.nextData();
          if (d === null) break;
          if (first && entry) { entry.addPlain(d); first = false; }
          await writeChunk(d);
        }
      }
      if (entry) entry.finalize();
      csock.removeListener("close", onGone);
      csock.removeListener("error", onGone);
      try { csock.end(); } catch {}
      try { up2.destroy(); } catch {}
    } catch (e) {
      csock.removeListener("close", onGone);
      csock.removeListener("error", onGone);
      writeSimple(csock, 502);
      if (entry) entry.finalize(e);
      try { if (up2) up2.destroy(); } catch {}
    }
  }

  function onConnection(csock) {
    conns.add(csock);
    csock.once("close", () => conns.delete(csock));
    csock.on("error", () => {});
    // allowHalfOpen（见 start()）：客户端半关闭后我方仍可回写响应。
    // 头阶段定时器：ByteStream 的 idle 定时器在 detach 时清不掉（reset 闭包
    // 无法移除），会误杀长静默隧道，故不用 idleMs，改为自己管理头阶段超时。
    const stream = new ByteStream(csock);
    const headTimer = setTimeout(() => { try { csock.destroy(); } catch {} }, HEAD_IDLE_MS);
    (async () => {
      let firstLine;
      try {
        firstLine = await stream.readLine();
      } catch {
        clearTimeout(headTimer);
        try { csock.destroy(); } catch {}
        return;
      }
      stream.detach(); // 头读取阶段之后 socket 监听交还（隧道/响应体阶段不再限空闲）
      if (/^CONNECT\s/i.test(firstLine)) await handleConnect(csock, firstLine, stream, headTimer);
      else await handleHttp(csock, firstLine, stream, headTimer);
    })().catch(() => { clearTimeout(headTimer); });
  }

  return {
    async start() {
      if (listening) return { port };
      // allowHalfOpen: true —— 客户端半关闭（FIN）后我方仍需回写完整响应，
      // 默认 false 会在收到 FIN 时自动 end 我方可写端，导致响应写不出去。
      server = net.createServer({ allowHalfOpen: true }, onConnection);
      server.on("error", () => {});
      // server 意外关闭时同步 listening 标志：否则 status() 报僵尸「listening=true」，
      // relayWatch（只信 status 标志）永不自愈，env 指向死端口（实例症状：插件目录
      // "fetch failed, tried through http://127.0.0.1:<死端口>"，实测发生过）。
      server.once("close", () => { if (server) listening = false; });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
      }).catch((e) => { server = null; throw e; });
      port = server.address().port;
      listening = true;
      if (report) report(`本地中继已启动 127.0.0.1:${port}`);
      return { port };
    },
    stop() {
      const had = listening;
      const oldPort = port;
      listening = false;
      port = null;
      for (const c of conns) { try { c.destroy(); } catch {} }
      conns.clear();
      if (server) { try { server.close(); } catch {} }
      server = null;
      if (report && had) report(`本地中继已停止（原 :${oldPort}）`);
    },
    status() {
      // 以真实 socket 为准：内存标志可能与实际脱节（close 竞态），状态必须可自愈
      const alive = Boolean(server && server.listening);
      if (listening !== alive) listening = alive;
      if (!alive) port = null;
      return { listening: alive, port, connections: conns.size };
    },
  };
}

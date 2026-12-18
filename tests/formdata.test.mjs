// tests/formdata.test.mjs — FormData 请求体（issue #17）
//
// 契约：
//   1) 命中 noProxy 时 body 原样交给原生 fetch，不被插件编码或拒绝；
//   2) 走代理时用平台编码器生成 multipart 字节，Content-Type 带 boundary，
//      Content-Length 与实际字节一致；
//   3) 日志保留状态与流量统计，但不把 multipart 正文写进预览；
//   4) 调用方显式指定 Content-Type 时不被默认值覆盖。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { proxiedFetch } from "../lib/proxy-fetch.js";
import { createTrafficLog } from "../lib/traffic-log.js";

const listen = (srv, port) => new Promise((resolve, reject) => {
  const onErr = (e) => reject(e);
  srv.once("error", onErr);
  srv.listen(port, "127.0.0.1", () => { srv.removeListener("error", onErr); resolve(); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 目标站：把收到的原始请求体与头原样回传（JSON），供断言。 */
function startTarget(port) {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        url: req.url,
        method: req.method,
        headers: req.headers,
        bodyB64: body.toString("base64"),
      }));
    });
  });
  return listen(srv, port).then(() => ({ srv }));
}

/** 前向 HTTP 代理（absolute-form 转发），保留原始头与体。 */
function startProxy(port) {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url);
    const fwd = { ...req.headers };
    delete fwd.connection;
    // 保留 content-length：本文件要断言插件算出的值与实际字节一致，不能让中转自己改成 chunked
    const p = http.request({
      host: u.hostname, port: +(u.port || 80), path: u.pathname + u.search,
      method: req.method, headers: fwd, agent: false,
    });
    p.on("response", (r) => { res.writeHead(r.statusCode || 200, r.headers); r.pipe(res); });
    p.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(p);
  });
  return listen(srv, port).then(() => ({ srv }));
}

const close = (...srvs) => { for (const s of srvs) { try { s.closeAllConnections(); } catch {} try { s.close(); } catch {} } };

function makeForm() {
  const form = new FormData();
  form.append("prompt", "一只猫 cat");
  form.append("image", new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])], { type: "image/png" }), "猫.png");
  form.append("image", new Blob([Buffer.from([0xff, 0xd8, 0xff, 0x02])], { type: "image/jpeg" }), "猫.png");
  return form;
}

test("FormData: noProxy 命中时原样交给原生 fetch，并正常记日志", async (t) => {
  const log = createTrafficLog({ previewBytes: 256 });
  const seen = [];
  const direct = async (input, init) => { seen.push(init); return new Response("ok", { status: 200 }); };
  const proxy = { protocol: "http", host: "127.0.0.1", port: 1, noProxy: ["127.0.0.1"] };
  const form = makeForm();

  const r = await proxiedFetch("http://127.0.0.1:8765/mock", { method: "POST", body: form }, proxy, direct, { begin: (m) => log.begin(m) });
  assert.equal(r.status, 200);
  assert.equal(seen.length, 1);
  assert.strictEqual(seen[0].body, form, "直连必须原样传 FormData，由原生 fetch 编码");

  const [entry] = log.list(5);
  assert.equal(entry.status, 200);
  assert.ok(entry.upBytes > 0, "仍要记录上行字节数");
  assert.equal(entry.reqPreview, null, "multipart 正文不进预览（避免把文件和字段写进日志）");
  t.after(() => close());
});

test("FormData: 走代理时 Content-Type 带 boundary、Content-Length 精确、目标能解析", async (t) => {
  const TARGET = 18961, PROXY = 18962;
  const target = await startTarget(TARGET);
  const proxy = await startProxy(PROXY);
  t.after(() => close(target.srv, proxy.srv));
  const log = createTrafficLog({ previewBytes: 256 });
  const cfg = { protocol: "http", host: "127.0.0.1", port: PROXY, noProxy: [] };
  const form = makeForm();
  const expectedPrompt = form.get("prompt");

  const r = await proxiedFetch("http://127.0.0.1:" + TARGET + "/upload", { method: "POST", body: form }, cfg, fetch, { begin: (m) => log.begin(m) });
  assert.equal(r.status, 200);
  const j = await r.json();
  const raw = Buffer.from(j.bodyB64, "base64");

  // Content-Length 与实际字节数一致
  assert.equal(Number(j.headers["content-length"]), raw.length, "Content-Length 必须等于实际发送字节数");
  // Content-Type 带 boundary，且能被平台的 multipart 解析器吃下
  assert.match(j.headers["content-type"], /^multipart\/form-data; boundary=/);
  const parsed = await new Response(raw, { headers: { "content-type": j.headers["content-type"] } }).formData();
  assert.equal(parsed.get("prompt"), expectedPrompt, "中文字段值必须原样到达");
  const files = parsed.getAll("image");
  assert.equal(files.length, 2, "同名文件两个都要在");
  assert.deepEqual(Buffer.from(await files[0].arrayBuffer()), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  assert.deepEqual(Buffer.from(await files[1].arrayBuffer()), Buffer.from([0xff, 0xd8, 0xff, 0x02]));

  await sleep(20);
  const [entry] = log.list(5);
  assert.equal(entry.status, 200, "日志保留状态");
  assert.ok(entry.upBytes > 0 && entry.downBytes > 0, "日志保留流量统计");
  assert.equal(entry.reqPreview, null, "multipart 正文不进预览");
});

test("FormData: 显式 Content-Type 不被默认值覆盖", async (t) => {
  const TARGET = 18963, PROXY = 18964;
  const target = await startTarget(TARGET);
  const proxy = await startProxy(PROXY);
  t.after(() => close(target.srv, proxy.srv));
  const cfg = { protocol: "http", host: "127.0.0.1", port: PROXY, noProxy: [] };
  const form = makeForm();
  const r = await proxiedFetch("http://127.0.0.1:" + TARGET + "/upload", {
    method: "POST", body: form, headers: { "Content-Type": "application/x-custom" },
  }, cfg, fetch);
  const j = await r.json();
  assert.equal(j.headers["content-type"], "application/x-custom");
});

test("FormData: Request 输入（body 已被读取成字节）也能发送并带 boundary", async (t) => {
  const TARGET = 18965, PROXY = 18966;
  const target = await startTarget(TARGET);
  const proxy = await startProxy(PROXY);
  t.after(() => close(target.srv, proxy.srv));
  const cfg = { protocol: "http", host: "127.0.0.1", port: PROXY, noProxy: [] };
  const req = new Request("http://127.0.0.1:" + TARGET + "/m", { method: "POST", body: makeForm() });
  const r = await proxiedFetch(req, {}, cfg, fetch);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.match(j.headers["content-type"], /^multipart\/form-data; boundary=/);
  const parsed = await new Response(Buffer.from(j.bodyB64, "base64"), { headers: { "content-type": j.headers["content-type"] } }).formData();
  assert.equal(parsed.get("prompt"), "一只猫 cat");
});

test("FormData: noProxy 时日志编码不影响直连（表单仍可被目标解析）", async (t) => {
  const TARGET = 18967;
  const target = await startTarget(TARGET);
  t.after(() => close(target.srv));
  const log = createTrafficLog({ previewBytes: 256 });
  const proxy = { protocol: "http", host: "127.0.0.1", port: 1, noProxy: ["127.0.0.1"] };
  const r = await proxiedFetch("http://127.0.0.1:" + TARGET + "/direct", {
    method: "POST", body: makeForm(),
  }, proxy, fetch, { begin: (m) => log.begin(m) });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.match(j.headers["content-type"], /^multipart\/form-data; boundary=/);
  const parsed = await new Response(Buffer.from(j.bodyB64, "base64"), { headers: { "content-type": j.headers["content-type"] } }).formData();
  assert.equal(parsed.get("prompt"), "一只猫 cat");
  assert.equal(parsed.getAll("image").length, 2);
  await sleep(20);
  const [entry] = log.list(5);
  assert.equal(entry.status, 200);
  assert.ok(entry.upBytes > 0);
  assert.equal(entry.reqPreview, null);
});

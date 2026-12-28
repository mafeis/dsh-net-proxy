// tests/pool.test.mjs — HTTP 代理连接复用（HTTP/1.1 keep-alive）
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { proxiedFetch, disposeProxyPool } from "../lib/proxy-fetch.js";

async function startProxy(handler) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  let connections = 0;
  srv.on("connection", () => { connections += 1; });
  return { srv, port, connections: () => connections };
}

test("连接池：同一代理/目标的连续请求复用一条 socket", async (t) => {
  const proxy = await startProxy((req, res) => { res.writeHead(200, { "Content-Length": 2 }); res.end("OK"); });
  t.after(async () => {
    disposeProxyPool();
    proxy.srv.closeAllConnections();
    await new Promise((r) => proxy.srv.close(r));
  });
  const cfg = { protocol: "http", host: "127.0.0.1", port: proxy.port, username: "", password: "", noProxy: [] };
  for (let i = 0; i < 3; i++) {
    const r = await proxiedFetch("http://example.invalid/pool-" + i, { method: "GET" }, cfg, fetch);
    assert.equal(await r.text(), "OK");
  }
  assert.equal(proxy.connections(), 1, "三次请求应复用同一条到代理的连接");
});

test("连接池：调用方显式 Connection: close 时不复用", async (t) => {
  const proxy = await startProxy((req, res) => { res.writeHead(200, { "Content-Length": 2 }); res.end("OK"); });
  t.after(async () => {
    disposeProxyPool();
    proxy.srv.closeAllConnections();
    await new Promise((r) => proxy.srv.close(r));
  });
  const cfg = { protocol: "http", host: "127.0.0.1", port: proxy.port, username: "", password: "", noProxy: [] };
  for (let i = 0; i < 2; i++) {
    const r = await proxiedFetch("http://example.invalid/close-" + i, { method: "GET", headers: { connection: "close" } }, cfg, fetch);
    assert.equal(await r.text(), "OK");
  }
  assert.equal(proxy.connections(), 2);
});

test("连接池：不读响应体（cancelled body）时连接不复用也不泄漏", async (t) => {
  const proxy = await startProxy((req, res) => {
    res.writeHead(200, { "Content-Length": 100 });
    res.write("x".repeat(10));
    // 剩余 body 不发送完；客户端消费一点后 cancel
  });
  t.after(async () => {
    disposeProxyPool();
    proxy.srv.closeAllConnections();
    await new Promise((r) => proxy.srv.close(r));
  });
  const cfg = { protocol: "http", host: "127.0.0.1", port: proxy.port, username: "", password: "", noProxy: [] };
  const r = await proxiedFetch("http://example.invalid/cancel", { method: "GET" }, cfg, fetch);
  const h = r.headers.get("content-length");
  assert.equal(h, "100");
  await r.body.cancel();
  const r2 = await proxiedFetch("http://example.invalid/after", { method: "GET", headers: { connection: "close" } }, cfg, fetch);
  assert.equal(r2.status, 200);
  // 第一请求的 socket 已被 cancel 销毁；第二请求用新连接
  assert.equal(proxy.connections(), 2);
  await r2.body.cancel();
});

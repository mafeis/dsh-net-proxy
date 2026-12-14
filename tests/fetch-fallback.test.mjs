// tests/fetch-fallback.test.mjs — 全局 fetch 包装器的直连回退（issue #16）
//
// 契约：只有「连不上代理」才回退；已知不可达时直接直连（零额外开销）；
// 请求体已被吃掉的请求标记不可达但不重放；关掉开关则完全保持旧行为。
import test from "node:test";
import assert from "node:assert/strict";
import { createFetchWrapper, replayable } from "../lib/fetch-fallback.js";

const PROXY = { protocol: "http", host: "127.0.0.1", port: 7890 };
const ok = (body) => ({ ok: true, body, status: 200 });

/** 假 health：可手动置 down，记录 markDown 次数。 */
function fakeHealth() {
  let down = false;
  let marks = 0;
  return {
    isDown: () => down,
    markDown() { marks += 1; down = true; },
    forceDown() { down = true; },
    get marks() { return marks; },
  };
}

function build({ fail, health = fakeHealth(), fallbackDirect = () => true } = {}) {
  const calls = { proxied: 0, direct: 0 };
  const wrapper = createFetchWrapper({
    originalFetch: async () => { calls.direct += 1; return ok("direct"); },
    proxyFor: () => PROXY,
    health,
    fallbackDirect,
    proxied: async () => { calls.proxied += 1; throw fail; },
  });
  return { wrapper, calls, health };
}

test("代理连接失败 → 当次改直连并标记不可达", async () => {
  const { wrapper, calls, health } = build({ fail: Object.assign(new Error("refused"), { code: "ECONNECT_PROXY" }) });
  const res = await wrapper("https://example.com/x");
  assert.equal(res.body, "direct");
  assert.equal(calls.direct, 1, "必须真的重试直连一次");
  assert.equal(calls.proxied, 1);
  assert.equal(health.isDown(), true, "失败本身要立刻升级为不可达");
  assert.equal(health.marks, 1);
});

test("已知不可达 → 不再尝试代理，直接直连", async () => {
  const health = fakeHealth();
  health.forceDown();
  const { wrapper, calls } = build({ fail: new Error("never"), health });
  const res = await wrapper("https://example.com/x");
  assert.equal(res.body, "direct");
  assert.equal(calls.proxied, 0, "已知死了就不该再付一次失败的代价");
  assert.equal(calls.direct, 1);
});

test("代理活着、目标侧失败（ECONNECT_TARGET）→ 不回退，原样抛出", async () => {
  const err = Object.assign(new Error("HTTP 407"), { code: "ECONNECT_TARGET" });
  const { wrapper, calls, health } = build({ fail: err });
  await assert.rejects(wrapper("https://example.com/x"), /407/);
  assert.equal(calls.direct, 0);
  assert.equal(health.isDown(), false, "407 是配置问题，不该被判成代理不可达");
});

test("请求体是流 → 标记不可达但当次不重放", async () => {
  const stream = { pipe() {} };
  const { wrapper, calls, health } = build({ fail: Object.assign(new Error("refused"), { code: "ECONNECT_PROXY" }) });
  await assert.rejects(wrapper("https://example.com/x", { method: "POST", body: stream }), /refused/);
  assert.equal(calls.direct, 0);
  assert.equal(health.isDown(), true, "下一次请求仍要受益于这次判定");
});

test("关掉自动直连 → 完全保持旧行为", async () => {
  const { wrapper, calls, health } = build({
    fail: Object.assign(new Error("refused"), { code: "ECONNECT_PROXY" }),
    fallbackDirect: () => false,
  });
  await assert.rejects(wrapper("https://example.com/x"), /refused/);
  assert.equal(calls.direct, 0);
  assert.equal(health.isDown(), false, "没开启就不该动 health");
  assert.equal(health.marks, 0);
});

test("replayable: 字面量体重放安全，流与带 body 的 Request 不安全", () => {
  assert.equal(replayable("u", undefined), true);
  assert.equal(replayable("u", { body: "text" }), true);
  assert.equal(replayable("u", { body: Buffer.from("x") }), true);
  assert.equal(replayable("u", { body: new URLSearchParams({ a: "1" }) }), true);
  assert.equal(replayable("u", { body: { pipe() {} } }), false);
  assert.equal(replayable("u", { body: { getReader() {} } }), false);
  const req = new Request("https://example.com/x", { method: "POST", body: "abc" });
  assert.equal(replayable(req, undefined), false, "Request.body 被归一化抽干，重放会丢 body");
  assert.equal(replayable(new Request("https://example.com/x"), undefined), true);
});

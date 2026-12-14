// tests/health.test.mjs — 代理可达性状态机（issue #16）
//
// 契约：连不上代理即判 down 并通知调用方切直连；探针成功即判 up 并通知切回；
// 换目标后旧检查的在途结果必须作废（不能把 A 的失败算到 B 头上）。
import test from "node:test";
import assert from "node:assert/strict";
import { createProxyHealth, isProxyUnreachable } from "../lib/health.js";

const PROXY = { protocol: "http", host: "127.0.0.1", port: 7890 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 可控探针：先把调用排队，测试自己决定每次的结果。 */
function controllable() {
  const calls = [];
  return {
    calls,
    check: () => new Promise((resolve, reject) => calls.push({ resolve, reject })),
  };
}

test("isProxyUnreachable: 只认「连不上代理」，不认目标侧失败", () => {
  assert.equal(isProxyUnreachable({ code: "ECONNECT_PROXY" }), true);
  assert.equal(isProxyUnreachable({ code: "ECONNECT_PROXY", cause: { code: "ECONNREFUSED" } }), true);
  const refused = Object.assign(new Error("outer"), { cause: { code: "ECONNREFUSED" } });
  assert.equal(isProxyUnreachable(refused), true);
  // 代理活着、目标失败：不能回退，否则 407/502 会被静默直连掩盖
  assert.equal(isProxyUnreachable({ code: "ECONNECT_TARGET" }), false);
  assert.equal(isProxyUnreachable({ code: "ETIMEOUT" }), false);
  assert.equal(isProxyUnreachable({ code: "EBODY" }), false);
  assert.equal(isProxyUnreachable(null), false);
});

test("health: 探针失败 → down 并通知；恢复 → up", async () => {
  const c = controllable();
  const seen = [];
  const h = createProxyHealth({ check: c.check, onChange: (s) => seen.push(s), upIntervalMs: 5, downIntervalMs: 5 });
  h.setTarget(PROXY);
  assert.equal(h.status().state, "unknown"); // 初始未知：不假装健康也不假装坏
  assert.equal(h.isDown(), false);

  await sleep(0);
  c.calls[0].reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
  await sleep(10);
  assert.equal(h.isDown(), true);
  assert.ok(seen.includes("down"));

  await sleep(10); // 等下一次重试排期
  c.calls[c.calls.length - 1].resolve(3);
  await sleep(10);
  assert.equal(h.isDown(), false);
  assert.ok(seen.includes("up"));
  h.dispose();
});

test("health: markDown 立即生效，且不必等探针", () => {
  const c = controllable();
  const h = createProxyHealth({ check: c.check, downIntervalMs: 60_000 });
  h.setTarget(PROXY);
  h.markDown({ code: "ECONNECT_PROXY", message: "boom" });
  assert.equal(h.isDown(), true);
  assert.equal(h.status().state, "down");
  assert.match(h.status().reason, /boom/);
  h.dispose();
});

test("health: setTarget(null) 停止看护并回到 unknown", () => {
  const c = controllable();
  const h = createProxyHealth({ check: c.check });
  h.setTarget(PROXY);
  h.markDown({ code: "ECONNECT_PROXY" });
  h.setTarget(null);
  assert.equal(h.isDown(), false);
  assert.equal(h.status().target, null);
  h.dispose();
});

test("health: 换目标后旧探针的结果作废", async () => {
  const c = controllable();
  const h = createProxyHealth({ check: c.check, upIntervalMs: 5, downIntervalMs: 5 });
  h.setTarget(PROXY);
  await sleep(0);
  const old = c.calls[0];
  h.setTarget({ protocol: "socks5", host: "127.0.0.1", port: 1080 }); // 换到 B，立刻发起新探针
  await sleep(0);
  old.resolve(1); // A 的旧结果：必须被丢弃
  await sleep(5);
  assert.equal(h.isDown(), false); // B 的探针还没结果，仍是 unknown
  assert.ok(c.calls.length >= 2);
  h.dispose();
});

test("health: 同一目标重复 setTarget 不重启看护（不重复探）", async () => {
  const c = controllable();
  const h = createProxyHealth({ check: c.check });
  h.setTarget(PROXY);
  await sleep(0);
  const before = c.calls.length;
  h.setTarget({ ...PROXY }); // 同 key
  await sleep(0);
  assert.equal(c.calls.length, before);
  h.dispose();
});

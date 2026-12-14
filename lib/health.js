// lib/health.js — 代理可达性状态机（issue #16）
//
// 背景：本插件的两层都装在进程级（globalThis.fetch 包装 + harness 的全局 dispatcher），
// 代理端口不通时宿主自己的模型/账号请求一起 ECONNREFUSED，整个 DSH 断网、只能手动关插件。
// 该状态机把「代理还活着吗」变成一份共享事实：包装层据此在不可达时直接放行直连，
// harness/desktop 层据此卸载策略，代理恢复后再自动装回去。
//
// 不变量：
//   1. 只有 enabled 且启用自动回退时才设目标；目标为 null 即停止看护、状态回到 unknown。
//   2. 状态变更同步通知 onChange（调用方在那里重装/卸载）——不防抖，抖动由错误代价承担：
//      「误判 up」只多一次失败重试，「误判 down」只绕一次代理，两者都可自愈。
//   3. 看护定时器一律 unref：不得把宿主优雅退出拖住（issue #12 的教训）。
//   4. 换目标后旧检查的在途结果作废（generation 计数），避免 A 的失败判到 B 头上。
import { probeTcp } from "./probe.js";

/** 连接代理本身失败的代码（lib/proxy/conn.js）；只有它算「代理不可达」。 */
export const PROXY_DOWN_CODE = "ECONNECT_PROXY";

/** 底层 socket 的硬失败码：ECONNECT_PROXY 的 cause 里出现时同样算不可达。 */
const CAUSE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"]);

/**
 * 该错误是否意味着「代理端点不可达」（而不是目标站点的问题）。
 * ECONNECT_TARGET（代理回了 502/407）不算：代理活着，回退直连会掩盖配置错误。
 */
export function isProxyUnreachable(err) {
  if (!err) return false;
  if (err.code === PROXY_DOWN_CODE) return true;
  const cause = err.cause;
  return Boolean(cause && typeof cause.code === "string" && CAUSE_CODES.has(cause.code));
}

/**
 * @param opts.check   TCP 探针（默认 probeTcp），注入便于测试
 * @param opts.onChange 状态变更回调（state, status）
 * @param opts.report  日志回调
 * @param opts.upIntervalMs   健康时的巡检间隔
 * @param opts.downIntervalMs 不可达时的重试间隔（快于巡检，便于尽快恢复）
 * @param opts.checkTimeoutMs 单次探针超时
 */
export function createProxyHealth({
  check = probeTcp,
  onChange = () => {},
  report = () => {},
  upIntervalMs = 10000,
  downIntervalMs = 2000,
  checkTimeoutMs = 1500,
} = {}) {
  let target = null;
  let key = null;
  let state = "unknown"; // unknown | up | down
  let reason = null;
  let since = Date.now();
  let timer = null;
  let running = false;
  let generation = 0;

  function snapshot() {
    return { state, since, reason, target: target ? `${target.protocol}://${target.host}:${target.port}` : null };
  }

  function emit() {
    since = Date.now();
    try { onChange(state, snapshot()); } catch {}
  }

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    if (!target) return;
    timer = setTimeout(tick, ms);
    timer.unref?.();
  }

  function set(next, why) {
    const changed = state !== next;
    const whyChanged = reason !== why;
    state = next;
    reason = why;
    if (changed) {
      report(next === "down"
        ? `代理不可达，已切换为直连（${why}），每 ${downIntervalMs}ms 重试`
        : `代理已恢复（${why}），切回代理`);
    }
    if (changed || whyChanged) emit();
  }

  async function tick() {
    timer = null;
    if (!target || running) return;
    const gen = generation;
    running = true;
    try {
      await check(target, { timeout: checkTimeoutMs });
      if (gen === generation && target) set("up", "TCP 探测成功");
    } catch (e) {
      if (gen === generation && target) set("down", (e && e.message) || String(e));
    } finally {
      running = false;
      if (gen === generation && target) schedule(state === "down" ? downIntervalMs : upIntervalMs);
    }
  }

  return {
    /** 设置看护目标；keys 相同则不重启看护。null = 停止并把状态复位为 unknown。 */
    setTarget(proxy) {
      const nextKey = proxy ? `${proxy.protocol}|${proxy.host}|${proxy.port}` : null;
      if (nextKey === key) return;
      key = nextKey;
      target = proxy || null;
      generation += 1;
      if (timer) { clearTimeout(timer); timer = null; }
      running = false;
      state = "unknown";
      reason = null;
      since = Date.now();
      emit();
      if (target) schedule(0); // 立刻探一次，不等首个周期
    },

    /** 热路径判定：已知不可达 → 调用方直接放行直连。 */
    isDown() { return state === "down"; },

    /** 请求失败后立即标记不可达（比等下一个巡检周期快一整个 RTT）。 */
    markDown(err) {
      if (!target || state === "down") return;
      generation += 1; // 作废在途检查，避免它把 up 写回来
      if (timer) { clearTimeout(timer); timer = null; }
      running = false;
      set("down", (err && err.message) || String(err));
      schedule(downIntervalMs);
    },

    status: snapshot,
    dispose() {
      target = null;
      key = null;
      generation += 1;
      if (timer) { clearTimeout(timer); timer = null; }
      state = "unknown";
      reason = null;
    },
  };
}

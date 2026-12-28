// lib/proxy/pool.js — HTTP 代理连接复用池（HTTP/1.1 keep-alive）
//
// 设计约束：
//   - 只存放「已握手完成、可直接发下一条请求」的 socket（HTTPS 是 TLS socket，HTTP 是到目标/代理的 socket）。
//   - 每个 key 最多 maxIdlePerKey 条，全局最多 maxIdle 条；idle 超时自动销毁。
//   - 空闲 socket 全部 unref（不阻止宿主退出），定时器也 unref。
//   - 空闲期间监听的 end/close/error 会在远端关连接时把它从池里摘掉，避免下一请求撞到死 socket。
const DEFAULT_IDLE_MS = 30_000;

export function createConnectionPool({ maxIdlePerKey = 2, maxIdle = 32, idleMs = DEFAULT_IDLE_MS } = {}) {
  const idle = new Map(); // key -> item[]
  let idleCount = 0;

  function detach(item) {
    if (item.timer) { clearTimeout(item.timer); item.timer = null; }
    const s = item.sock;
    s.removeListener("close", item.onClose);
    s.removeListener("end", item.onEnd);
    s.removeListener("error", item.onError);
  }

  function removeItem(key, item) {
    const arr = idle.get(key);
    if (!arr) return false;
    const i = arr.indexOf(item);
    if (i === -1) return false;
    arr.splice(i, 1);
    if (!arr.length) idle.delete(key);
    return true;
  }

  function drop(key, item) {
    if (!removeItem(key, item)) return;
    idleCount -= 1;
    detach(item);
    try { item.sock.destroy(); } catch {}
  }

  return {
    acquire(key) {
      const arr = idle.get(key);
      if (!arr) return null;
      while (arr.length) {
        const item = arr.pop();
        idleCount -= 1;
        if (!arr.length) idle.delete(key);
        detach(item);
        const s = item.sock;
        if (!s.destroyed && !s.readableEnded && !s.writableEnded) {
          // 不要 pause：显式 pause 后仅重新添加 'data' 监听不会恢复流动（Node 语义），
          // 会让复用连接上的响应永远读不到；空闲期已经 resume，直接交回即可。
          try { s.resume(); s.ref?.(); } catch {}
          return s;
        }
        try { s.destroy(); } catch {}
      }
      return null;
    },

    release(key, sock) {
      if (!sock || sock.destroyed || sock.readableEnded || sock.writableEnded) {
        try { sock?.destroy?.(); } catch {}
        return false;
      }
      let arr = idle.get(key);
      if ((arr && arr.length >= maxIdlePerKey) || idleCount >= maxIdle) {
        try { sock.destroy(); } catch {}
        return false;
      }
      const item = { sock, timer: null, onClose: null, onEnd: null, onError: null };
      const dropThis = () => drop(key, item);
      item.onClose = dropThis;
      item.onEnd = dropThis;
      item.onError = dropThis;
      sock.once("close", item.onClose);
      sock.once("end", item.onEnd);
      sock.once("error", item.onError);
      sock.unref?.();
      try { sock.resume(); } catch {} // 让 FIN 及时触发 end/close，空闲期就能把死连接摘掉
      item.timer = setTimeout(dropThis, idleMs);
      item.timer.unref?.();
      if (!arr) { arr = []; idle.set(key, arr); }
      arr.push(item);
      idleCount += 1;
      return true;
    },

    dispose() {
      for (const [key, arr] of idle) {
        for (const item of arr) {
          detach(item);
          try { item.sock.destroy(); } catch {}
        }
        idle.delete(key);
      }
      idleCount = 0;
    },

    status() {
      return { idle: idleCount, keys: idle.size };
    },
  };
}

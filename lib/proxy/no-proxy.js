// lib/proxy/no-proxy.js — NO_PROXY 判定（纯函数，无依赖）
//
// 性能：noProxy 列表由配置缓存提供、内容是稳定的，故按数组身份 WeakMap 缓存编译结果；
// 每条请求只做 host 匹配，不再重复 lowercase / 切分 / CIDR 解析。
// 热路径调用方（lib/proxy/request.js）直接传已解析好的 URL 对象，省掉第二次 new URL。

/** IPv4 字面量转 32 位整数。非 IPv4 返回 null。 */
function ipv4ToInt(s) {
  const p = String(s).split(".");
  if (p.length !== 4) return null;
  let n = 0;
  for (const part of p) {
    const v = Number(part);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** 把一条 noProxy 条目归一化为匹配规则（null = 空条目，忽略）。 */
function compileRule(raw) {
  if (!raw) return null;
  const e = String(raw).trim().toLowerCase();
  if (!e) return null;
  if (e === "*") return { port: null, any: true };
  if (e === "<local>") return { port: null, local: true };

  // 拆出条目里的 host 与可选端口。IPv6 字面量含多个冒号，不能按 "host:port" 简单切分：
  //   "::1" → host "::1"；"[::1]:443" → host "::1" port 443；"example.com:443" → host+port。
  let onlyHost = e;
  let ePort = null;
  if (e.startsWith("[")) {
    const close = e.indexOf("]");
    if (close !== -1) {
      onlyHost = e.slice(1, close);
      const rest = e.slice(close + 1);
      if (rest.startsWith(":")) ePort = Number(rest.slice(1));
    }
  } else if ((e.match(/:/g) || []).length === 1 && /:\d+$/.test(e)) {
    const ci = e.lastIndexOf(":");
    ePort = Number(e.slice(ci + 1));
    onlyHost = e.slice(0, ci);
  }
  // 前导点形式 ".example.com"：等价于 "example.com"（匹配本域 + 全部子域）。
  if (onlyHost.startsWith(".")) onlyHost = onlyHost.slice(1);

  if (onlyHost.includes("/")) {
    const [cidrHost, cidrStr] = onlyHost.split("/");
    return { port: ePort, cidr: parseInt(cidrStr, 10), base: ipv4ToInt(cidrHost) };
  }
  if (onlyHost === "*") return { port: ePort, any: true };
  // ".*" 前缀通配（Windows ProxyOverride 风格）与 "*.foo.com" 形式（等价 "foo.com" 后缀匹配）
  if (onlyHost.startsWith("*")) onlyHost = onlyHost.slice(1);
  if (onlyHost.startsWith(".")) onlyHost = onlyHost.slice(1);
  if (onlyHost.endsWith(".*")) return { port: ePort, prefix: onlyHost.slice(0, -1) };
  return { port: ePort, host: onlyHost };
}

const COMPILED = new WeakMap();

function compileNoProxy(noProxy) {
  let rules = COMPILED.get(noProxy);
  if (!rules) {
    rules = [];
    for (const raw of noProxy) {
      const r = compileRule(raw);
      if (r) rules.push(r);
    }
    COMPILED.set(noProxy, rules);
  }
  return rules;
}

function matches(rule, host, hostNoBrackets, port) {
  // 端口限定：目标端口未知或与条目不符，都不算命中
  if (rule.port != null && (port == null || rule.port !== port)) return false;
  if (rule.local) {
    return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "[::1]" || hostNoBrackets.startsWith("127.");
  }
  if (rule.any) return true;
  if (rule.cidr !== undefined) {
    const ip = ipv4ToInt(hostNoBrackets);
    if (ip == null || rule.base == null || !Number.isInteger(rule.cidr)) return false;
    if (rule.cidr === 0) return true;
    if (rule.cidr >= 1 && rule.cidr <= 32) {
      const mask = rule.cidr === 32 ? 0xffffffff : ~((1 << (32 - rule.cidr)) - 1) >>> 0;
      return (ip & mask) === (rule.base & mask);
    }
    return false;
  }
  if (rule.prefix !== undefined) {
    return host.startsWith(rule.prefix) || hostNoBrackets.startsWith(rule.prefix);
  }
  // 精确/后缀：host 与去括号形式都参与比较（"[::1]" 与 "::1" 等价）
  return host === rule.host || hostNoBrackets === rule.host || host.endsWith("." + rule.host) || hostNoBrackets.endsWith("." + rule.host);
}

/**
 * 判定 URL 是否命中 noProxy（命中则直连）。支持：
 *   - `example.com` / `.example.com`：host 精确 / 后缀
 *   - `example.com:443`：host+端口
 *   - IPv4 CIDR `10.0.0.0/8`、`128.0.0.0/8`
 *   - `*`（全部命中）
 *   - `<local>`（回环/局域网，简化：回环即命中）
 *   - IPv6 字面量 `::1` / `[::1]` / `[::1]:443`（URL.hostname 自带方括号，须对齐比较）
 * rawUrl 可为 URL 对象（热路径复用已解析结果）或字符串。
 */
export function isNoProxy(rawUrl, noProxy) {
  if (!Array.isArray(noProxy) || noProxy.length === 0) return false;
  let host, port = null;
  try {
    const u = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
    host = u.hostname.toLowerCase(); // 注意：IPv6 形如 "[::1]"（带方括号）
    port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
  } catch {
    host = String(rawUrl).toLowerCase();
  }
  const hostNoBrackets = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  for (const rule of compileNoProxy(noProxy)) {
    if (matches(rule, host, hostNoBrackets, port)) return true;
  }
  return false;
}

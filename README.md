# dsh-net-proxy

[![awesome · DSH plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

让 DeepSeek Harness 里 **agent 发起的网络请求**（`web_search`、`web_fetch`、调用外部 API）走你配置的代理（HTTP / HTTPS CONNECT / SOCKS5），并在设置页里开关、看日志。

![网络代理设置页](https://raw.githubusercontent.com/mafeis/dsh-net-proxy/main/assets/screenshot-net-proxy.png)

## 安装

```bash
dsh plugin --profile web add dsh-net-proxy
```

`--profile` 后面换成你在用的 profile 名（桌面版通常是 `desktop`）。装完重启一次 `dsh web`（桌面版重启应用）。从 GitHub 直装可以用
`dsh plugin --profile web add github:mafeis/dsh-net-proxy`，也可以手动在 profile 的
`cordis.patch.yml` 加一段：

```yaml
- insert:
    - id: net-proxy
      name: 'dsh-net-proxy'
```

## 快速上手

1. 打开 **设置 → 网络代理**。
2. 勾选 **启用代理**，填代理地址和端口（比如 `127.0.0.1:7890`），保存，立即生效。
3. 如果代理软件开启了「系统代理」，直接勾 **跟随系统代理** 更省事：每 3 秒自动同步，v2rayN / Clash 换端口不用回来改。
4. 点 **测试连接** 可以确认链路通不通。

## 功能

- **两条通道都走代理**：进程里的 `fetch`（模型、账号、外部 API）和 `web_fetch` 的代理层都会接管；停用或卸载时原样还原，不留尾巴。
- **代理挂了也不断网**（0.8.4，默认开启）：检测到代理端口不通会自动改走直连，设置页会红字提示「当前是直连」；代理恢复后 2 秒内切回。不想这样可以在设置里关掉 **代理不可达时自动直连**，关掉后代理一断就是连接失败。
- **跟随系统代理**：自动跟着系统代理开关和端口变化，系统关了就回退手填地址；Windows 的绕过列表会并入 `NO_PROXY`。PAC 暂不支持自动跟随，会用你的手填地址并提示。
- **请求日志**：经过插件的请求一条一记（方法、URL、状态、耗时、流量、内容预览），只在内存里留最近 500 条，不落盘、不外发。点条目能看解析好的 JSON 详情。
- **流量图表**：时间线、状态分布、耗时分布、通道分布、目标主机 Top 10，5 秒刷新。
- **设置页**：开关即时生效，带连通性测试；配色跟随宿主主题。
- **连接复用**：同一代理、同一目标的 HTTP/1.1 连接按需复用（keep-alive），减少重复建连和 TLS 握手；空闲连接会自动回收，不拖住进程退出。
- **零额外依赖**：代理栈、日志、图表都是 Node 原生模块 + 自绘，不引第三方运行时包。

### 不代理的范围

- **Desktop 右侧「浏览器」**：它是 Electron 的 `<webview>`，代理在 Electron 主进程的 session 里；插件跑在子 Node 进程、够不到它，所以设置页里改代理对侧边栏不生效，日志里也没有它的记录。侧边栏始终跟随系统代理（见 [#6](https://github.com/mafeis/dsh-net-proxy/issues/6)）。
- **HTTPS 隧道内部**：内容加密看不到，只记录目标主机和字节数。

## 配置

设置页够用；也可以直接改 `~/.dsh/net-proxy.json`（设了 `DSH_HOME` 则是 `$DSH_HOME/net-proxy.json`），保存后自动热加载。

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关 |
| `followSystem` | `false` | 跟随系统代理 |
| `protocol` | `http` | `http`（含 CONNECT 隧道）或 `socks5` |
| `host` / `port` | `127.0.0.1` / `7890` | 代理地址 |
| `username` / `password` | 空 | 代理认证（可选） |
| `noProxy` | `["127.0.0.1","localhost","::1"]` | 命中直连；支持域名后缀、`host:port`、IPv4 CIDR、`*`、`<local>` |
| `timeout` | `60000` | 代理转发的超时（毫秒）；设置页按秒填 |
| `fallbackDirect` | `true` | 代理不可达时自动直连 |
| `alpn` | `http/1.1` | TLS ALPN：`http/1.1` 最稳（默认），`h2` 优先 HTTP/2 并自动降级，`off` 不声明 |
| `h2Fallback` | `true` | `alpn: "h2"` 时，握手被重置且请求还没发出就自动用 HTTP/1.1 重试一次 |
| `logEnabled` | `true` | 请求日志开关 |
| `logPreviewBytes` | `512` | 每侧内容预览最大字节数（0 = 不记内容，最大 8192） |

### 需要调 ALPN 吗？

默认只声明 `http/1.1`，对多数代理最稳。两点例外：

- 遇到 `TLS to <host> failed: read ECONNRESET`（代理一看到 h2 就重置连接）：保持默认即可，已经避开了。
- 目标是**只支持 h2** 的服务：把 `alpn` 改成 `h2`，插件会在 h2 握手失败且请求未发出时自动用 `http/1.1` 重试（可用 `h2Fallback: false` 关掉重试）。

## 常见问题

**代理软件没开，DSH 会不会断网？**
默认不会：自动改直连，设置页会提示。只有把 `fallbackDirect` 关掉，代理不通才会让请求失败。

**装了但是设置里没有「网络代理」？**
重启一次 `dsh web`（桌面版重开），再确认 profile 里装的是当前版本：`npm view dsh-net-proxy version`。

**日志里看不到 `web_fetch` 的请求？**
`web_fetch` 走本地中继，日志里显示为 `CONNECT ...` 或明文 http 请求；如果你的代理被设成 `socks5` 也支持（中继会桥接）。若 `web_fetch` 完全没经过代理，先跑兼容自检（见下）。

**兼容哪些 DSH 版本？**
0.1 线、0.2 线、0.3 线、0.4 线（0.3.0-alpha.1 起，含 rc 和所有 0.3.x / 0.4.x）。版本声明按整条线放行（`<0.5.0-0`）而不是钉小版本——DSH 只要有一条 peer 不满足就会静默跳过整个插件。

**换 DSH 版本后插件不生效？**
跑一下自检，它会用真实的 cordis + webserver 挂载插件并请求两条设置路由：

```bash
node tools/dsh-compat-probe.mjs <含 node_modules/@deepseek-ai 的目录>
```

它会优先挂载 `npm run build` 生成的发布入口 `dist/index.js`（与 DSH 实际加载的是同一份产物）；退出码非 0 说明挂载或路由有硬错误。

## 开发

```bash
npm install          # 首次
npm test             # 会自动构建 client 和 server 并跑全部测试
npm run lint
npm run build        # src/client.js → lib/client.js；lib/ → dist/index.js
```

- 浏览器设置页源码在 `src/client.js`，**改完执行 `npm run build`**，发布包里是压缩后的 `lib/client.js`。
- 主机侧源码在 `lib/`（测试直接跑源码）；发布包里是 esbuild 打包压缩后的 `dist/index.js`。调试堆栈信息时优先看 `lib/` 源码。
- 问题反馈：[GitHub Issues](https://github.com/mafeis/dsh-net-proxy/issues)
- 变更历史：[GitHub Releases](https://github.com/mafeis/dsh-net-proxy/releases)

## 许可证

MIT

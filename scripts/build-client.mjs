// scripts/build-client.mjs — 把可读的浏览器源码压成发布用的 lib/client.js
//
// 为什么有构建步骤：lib/client.js 是浏览器侧手写 UMD 工厂（window.__ModuleLoader__.load），
// 占发布包体积的三成多。压缩后体积约少四分之一、浏览器解析也更快；源码仍以 src/client.js 维护。
// 行为不变：只做压缩（minify），不改写任何 exports / 工厂协议。
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await build({
  entryPoints: [path.join(root, "src", "client.js")],
  outfile: path.join(root, "lib", "client.js"),
  bundle: false,
  minify: true,
  target: ["es2020"],
  platform: "browser",
  charset: "utf8",
  legalComments: "none",
  logLevel: "info",
});

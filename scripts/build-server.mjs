// scripts/build-server.mjs — 把 Node 侧入口打成单个压缩 ESM（发布用 dist/index.js）
// 源码仍在 lib/（可读、可单测）；测试与开发直接 import lib，发布包只带 dist。
import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(root, "dist", "index.js");
await fs.mkdir(path.dirname(outfile), { recursive: true });
const result = await build({
  entryPoints: [path.join(root, "lib", "index.js")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node18"],
  minify: true,
  legalComments: "none",
  // Electron 运行时由宿主提供；@deepseek-ai/* 是 peerDependencies，也由宿主解析
  external: ["@deepseek-ai/*", "electron"],
  logLevel: "warning",
});
if (result.errors.length) process.exit(1);
const stat = await fs.stat(outfile);
console.log(`dist/index.js: ${(stat.size / 1024).toFixed(1)} KB (bundled + minified)`);

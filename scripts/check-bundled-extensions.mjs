#!/usr/bin/env node
/**
 * 随包扩展文件可解析——打包时跑的一遍（检查本体在 scripts/guard/checks/bundled-extensions-parse.mjs）。
 * 命中即退出码 1，scripts/build.mjs 据此中止打包：扩展部署进智能体目录以后引擎一加载就退，应用能开、会话发不出去。
 *
 * 用法（仓库根目录）：node scripts/check-bundled-extensions.mjs
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./guard/checks/bundled-extensions-parse.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let findings;
try {
  findings = run(root);
} catch (error) {
  console.error(`[check-bundled-extensions] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
if (findings.length > 0) {
  console.error(`[check-bundled-extensions] 随包扩展有 ${findings.length} 处解析不了：`);
  for (const f of findings) console.error(`  ${f.file}:${f.line}  ${f.message}`);
  process.exit(1);
}
console.log("[check-bundled-extensions] 随包扩展都能解析");

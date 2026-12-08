#!/usr/bin/env node
/**
 * lint-summary.mjs —— 跑一遍 oxlint，把结果按目录、按规则数出来；可以和一条「预算」比。
 *
 * 背景（v0.10.1 需求8）：静态检查是先只报告、不阻断——存量按批修。为了让「存量不再涨」有数可对，
 * 每个批次收尾时跑一遍：总数不许超过预算（预算 = 上一次记下的基线，写进版本的测试证据里）。
 *
 * 用法（仓库根目录）：
 *   node scripts/lint-summary.mjs                       # 只打印摘要
 *   node scripts/lint-summary.mjs --budget 936          # 总数超过 936 就退出码 1
 *   node scripts/lint-summary.mjs --out <摘要.md> --json <原始.json> [--label 文字]
 *
 * 口径：数量按 oxlint 的 json 输出逐条数（一条问题 = 一行输出）；`third_party/` 在 .oxlintrc.json 里被忽略，不计。
 * 退出码：0 = 没超预算（或没给预算）；1 = 超了预算 / oxlint 自己没跑起来（退出码不是 0、1、2 之外的约定见下）。
 *   oxlint 有「错误」级别的问题时退出码是 1——那是它的正常返回，不当成没跑起来。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const budget = opt("--budget");
const outAt = opt("--out");
const jsonAt = opt("--json");
const label = opt("--label") ?? "";

const bin = path.join(ROOT, "node_modules", "oxlint", "bin", "oxlint");
if (!fs.existsSync(bin)) {
  console.error("没装 oxlint（node_modules/oxlint 不在）——先 npm install");
  process.exit(1);
}
const startedAt = Date.now();
const r = spawnSync(process.execPath, [bin, "-f", "json"], { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
if (r.status !== 0 && r.status !== 1) {
  console.error(`oxlint 没跑起来（退出码 ${r.status}）：${(r.stderr || r.stdout || "").slice(0, 600)}`);
  process.exit(1);
}
let diagnostics;
try {
  diagnostics = JSON.parse(r.stdout).diagnostics ?? [];
} catch {
  console.error(`oxlint 的输出不是 JSON：${(r.stdout || r.stderr || "").slice(0, 600)}`);
  process.exit(1);
}

const slash = (p) => p.replace(/\\/g, "/");
const count = (items, key) => {
  const m = new Map();
  for (const item of items) m.set(key(item), (m.get(key(item)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
};
const errors = diagnostics.filter((d) => d.severity === "error").length;
const warnings = diagnostics.length - errors;
const byDir = count(diagnostics, (d) => slash(d.filename).split("/")[0]);
const byRule = count(diagnostics, (d) => d.code ?? "<没有规则名>");
const byFile = count(diagnostics, (d) => slash(d.filename));
/** React Compiler 的合规体检规则（第五批只做体检）：这些规则的名字是定的那几条。 */
const COMPILER_RULES = [
  "react(set-state-in-effect)",
  "react(refs)",
  "react(immutability)",
  "react(static-components)",
  "react(preserve-manual-memoization)",
  "react(globals)",
  "react(purity)",
  "react(error-boundaries)",
  "react(use-memo)",
  "react(no-deriving-state-in-effects)",
  "react(incompatible-library)",
];
const compiler = byRule.filter(([rule]) => COMPILER_RULES.includes(rule));
const compilerTotal = compiler.reduce((n, [, c]) => n + c, 0);
const overBudget = budget !== undefined && diagnostics.length > Number(budget);

const lines = [
  `# 静态检查摘要${label ? ` · ${label}` : ""}`,
  "",
  `- 取的时间：${new Date().toLocaleString("zh-CN", { hour12: false })}｜用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒｜规则配置：\`.oxlintrc.json\``,
  `- **共 ${diagnostics.length} 条**：告警 ${warnings}、错误 ${errors}；涉及 ${byFile.length} 个文件${budget !== undefined ? `；预算 ${budget} → ${overBudget ? "**超了**" : "没超"}` : ""}`,
  "",
  "## 按目录",
  "",
  "| 目录 | 条数 |",
  "|---|---|",
  ...byDir.map(([dir, n]) => `| ${dir} | ${n} |`),
  "",
  "## 按规则",
  "",
  "| 规则 | 条数 |",
  "|---|---|",
  ...byRule.map(([rule, n]) => `| ${rule} | ${n} |`),
  "",
  "## React Compiler 合规体检（第五批只做体检，这次顺带出数）",
  "",
  `共 ${compilerTotal} 条：`,
  "",
  ...compiler.map(([rule, n]) => `- ${rule}：${n}`),
  "",
];
const text = lines.join("\n");
console.log(
  `oxlint：共 ${diagnostics.length} 条（告警 ${warnings}、错误 ${errors}），${byFile.length} 个文件` +
    (budget !== undefined ? `｜预算 ${budget} → ${overBudget ? "超了" : "没超"}` : ""),
);
for (const [dir, n] of byDir) console.log(`   ${String(n).padStart(5)}  ${dir}`);
console.log(`   React Compiler 合规：${compilerTotal} 条`);
if (outAt) {
  fs.mkdirSync(path.dirname(path.resolve(outAt)), { recursive: true });
  fs.writeFileSync(outAt, text);
  console.log(`摘要：${path.resolve(outAt)}`);
}
if (jsonAt) {
  fs.mkdirSync(path.dirname(path.resolve(jsonAt)), { recursive: true });
  fs.writeFileSync(jsonAt, r.stdout);
  console.log(`原始输出：${path.resolve(jsonAt)}`);
}
process.exit(overBudget ? 1 : 0);

#!/usr/bin/env node
/**
 * base-baseline.mjs —— 底座同口径基线：一次跑完「两条类型检查 + 前端测试 + Rust 库检查与库测试（+ 静态检查）」，
 * 把条数、告警数、耗时记成一份 JSON 和一份人读的摘要。
 *
 * 用在升级前后的对账上（技术底座升级每一批：升级前记一次、升级后记一次，差异要能说出来是哪一步弄的），
 * 以及版本收尾时的总闸。
 *
 * 用法（仓库根目录；**开发实例要先停掉**——它占着 Rust 的构建目录）：
 *   node scripts/base-baseline.mjs --out <目录> [--label 升级前] [--only tsc,vitest,cargo,lint]
 *
 * 跑的几步（--only 不写就是全都跑；lint 只在装了 oxlint 时才算数）：
 *   tsc      两条类型检查：tsc -b（本地口径）和 CI 那条 tsc -p tsconfig.app.json --noEmit --incremental false
 *   vitest   全量前端测试（条数、文件数、跳过数）
 *   cargo    cargo check --lib 的告警数 + cargo test --lib 的条数
 *   lint     oxlint 报出的告警数与错误数
 *
 * 产物：<目录>/baseline.json（机器读）、<目录>/摘要.md（人读）、<目录>/<步骤>.log（原始输出的末尾）。
 * 退出码：0 = 跑过的每一步都过；1 = 有一步没过（退出码非 0、类型检查有错、有失败的用例）；2 = 用法不对。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const NODE = process.execPath;
const CARGO = ["--manifest-path", "src-tauri/Cargo.toml"];

const args = process.argv.slice(2);
const outAt = args.includes("--out") ? args[args.indexOf("--out") + 1] : undefined;
const label = args.includes("--label") ? args[args.indexOf("--label") + 1] : "";
const only = args.includes("--only")
  ? new Set((args[args.indexOf("--only") + 1] ?? "").split(",").filter(Boolean))
  : null;
if (!outAt || path.resolve(outAt) === ROOT) {
  console.error("用法：node scripts/base-baseline.mjs --out <目录> [--label 文字] [--only tsc,vitest,cargo,lint]");
  process.exit(2);
}
const want = (group) => !only || only.has(group);

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, "");
const gitHead = (() => {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "<读不到>";
})();

/** 跑一条命令，收原始输出、退出码、耗时。 */
function run(id, cmd, argv) {
  const startedAt = Date.now();
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const text = stripAnsi(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  const log = path.join(outAt, `${id}.log`);
  fs.appendFileSync(log, text.split("\n").slice(-400).join("\n") + "\n");
  return { id, ms: Date.now() - startedAt, code: r.status, text };
}

fs.mkdirSync(outAt, { recursive: true });
for (const id of ["tsc", "vitest", "cargo-check", "cargo-test", "lint"]) {
  const log = path.join(outAt, `${id}.log`);
  if (fs.existsSync(log)) fs.rmSync(log);
}

const steps = [];
const push = (step) => {
  steps.push(step);
  console.log(`${step.ok ? "过" : "没过"}  ${step.id.padEnd(12)} ${String(Math.round(step.ms / 1000)).padStart(4)} 秒  ${step.summary}`);
};

if (want("tsc")) {
  for (const [id, argv, what] of [
    ["tsc", ["node_modules/typescript/bin/tsc", "-b"], "tsc -b（本地口径）"],
    ["tsc-ci", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.app.json", "--noEmit", "--incremental", "false"], "CI 那条类型检查"],
  ]) {
    const r = run(id, NODE, argv);
    const errors = [...new Set([...r.text.matchAll(/^(?:[^\n]*?)error TS\d+:/gm)].map((m) => m[0]))].length;
    push({ id, what, ms: r.ms, errors, ok: r.code === 0 && errors === 0, summary: `${what}：${errors} 个类型错误（退出码 ${r.code}）` });
  }
}

if (want("vitest")) {
  const r = run("vitest", NODE, ["node_modules/vitest/vitest.mjs", "run"]);
  const num = (re) => Number(r.text.match(re)?.[1] ?? NaN);
  const counts = {
    filesPassed: num(/Test Files\s+(\d+) passed/),
    filesFailed: num(/Test Files\s+(?:\d+ passed \| )?(\d+) failed/) || 0,
    testsPassed: num(/Tests\s+(\d+) passed/),
    testsFailed: num(/Tests\s+(?:[\d| ]*?)(\d+) failed/) || 0,
    testsSkipped: num(/Tests\s+(?:[\d| ]*?)(\d+) skipped/) || 0,
    testsTodo: num(/Tests\s+(?:[\d| ]*?)(\d+) todo/) || 0,
  };
  const ok = r.code === 0 && counts.testsFailed === 0 && counts.filesFailed === 0 && Number.isFinite(counts.testsPassed);
  push({
    id: "vitest",
    ms: r.ms,
    counts,
    ok,
    summary: ok
      ? `vitest：${counts.filesPassed} 个文件、${counts.testsPassed} 条过（跳过 ${counts.testsSkipped}、待办 ${counts.testsTodo}）`
      : `vitest 没过：退出码 ${r.code}；${JSON.stringify(counts)}`,
  });
}

if (want("cargo")) {
  const check = run("cargo-check", "cargo", ["check", ...CARGO, "--lib"]);
  const checkWarnings = [...new Set([...check.text.matchAll(/^warning(?:\[[^\]]+\])?:/gm)].map((m) => m[0].trim()))].length;
  push({
    id: "cargo-check",
    ms: check.ms,
    warnings: checkWarnings,
    ok: check.code === 0 && checkWarnings === 0,
    summary: `cargo check --lib：${checkWarnings} 条告警（退出码 ${check.code}）`,
  });
  const test = run("cargo-test", "cargo", ["test", ...CARGO, "--lib"]);
  const results = [...test.text.matchAll(/test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored/g)].map((m) => ({
    status: m[1],
    passed: Number(m[2]),
    failed: Number(m[3]),
    ignored: Number(m[4]),
  }));
  const passed = results.reduce((n, r) => n + r.passed, 0);
  const failed = results.reduce((n, r) => n + r.failed, 0);
  const ignored = results.reduce((n, r) => n + r.ignored, 0);
  const ok = test.code === 0 && results.length > 0 && failed === 0 && results.every((r) => r.status === "ok");
  push({
    id: "cargo-test",
    ms: test.ms,
    counts: { passed, failed, ignored },
    ok,
    summary: ok
      ? `cargo test --lib：${passed} 条过${ignored ? `（另有 ${ignored} 条标了忽略）` : ""}`
      : `cargo test --lib 没过：退出码 ${test.code}；${JSON.stringify(results)}`,
  });
}

if (want("lint")) {
  const bin = path.join(ROOT, "node_modules", "oxlint", "bin", "oxlint");
  if (!fs.existsSync(bin)) {
    push({ id: "lint", ms: 0, ok: false, summary: "没装 oxlint（node_modules/oxlint 不在）——先 npm install" });
  } else {
    const r = run("lint", NODE, [bin]);
    const warnings = Number(r.text.match(/Found (\d+) warnings?/)?.[1] ?? NaN);
    const errors = Number(r.text.match(/and (\d+) errors?/)?.[1] ?? 0);
    const files = Number(r.text.match(/Finished in [\d.]+(?:ms|s) on (\d+) files/)?.[1] ?? NaN);
    const ok = Number.isFinite(warnings);
    push({
      id: "lint",
      ms: r.ms,
      counts: { warnings, errors, files },
      ok,
      summary: ok ? `oxlint：${files} 个文件，${warnings} 条告警、${errors} 条错误（退出码 ${r.code}）` : "oxlint 的输出读不出条数",
    });
  }
}

const failed = steps.filter((s) => !s.ok);
const record = {
  label,
  at: new Date().toISOString(),
  head: gitHead,
  node: process.version,
  ok: failed.length === 0,
  steps,
};
fs.writeFileSync(path.join(outAt, "baseline.json"), JSON.stringify(record, null, 2) + "\n");
const lines = [
  `# 底座基线${label ? ` · ${label}` : ""}`,
  "",
  `- 取的时间：${new Date().toLocaleString("zh-CN", { hour12: false })}｜代码：\`${gitHead}\`｜Node ${process.version}`,
  `- 结论：${failed.length === 0 ? "跑过的每一步都过" : `有 ${failed.length} 步没过`}`,
  "",
  "| 步骤 | 用时（秒） | 结果 |",
  "|---|---|---|",
  ...steps.map((s) => `| ${s.id} | ${Math.round(s.ms / 1000)} | ${s.summary} |`),
  "",
];
fs.writeFileSync(path.join(outAt, "摘要.md"), lines.join("\n"));
console.log(lines.filter((l) => l.startsWith("| ") && !l.startsWith("| 步骤")).join("\n"));
console.log(`记在：${path.resolve(outAt)}`);
process.exit(failed.length ? 1 : 0);

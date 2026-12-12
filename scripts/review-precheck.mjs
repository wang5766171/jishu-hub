#!/usr/bin/env node
/**
 * review-precheck.mjs —— 评审开场预检：工具预检 + 按改动范围分的扫描报告。
 * 自己不再另写一套扫描：扫描本体与判定口径都在守卫里（`npm run guard`，scripts/guard/checks/ 的检查模块），
 * 本脚本遍历约束登记表里 guard.kind === "scan" 的检查，经 scripts/guard/scans.mjs 跑同一批模块、
 * 读守卫的同一份基线，只做报告——「有输出 ≠ 违规」，命中逐条人工定性后再定 P 级。
 *
 * 工具预检（对着 package.json 的 scripts 核过的现行命令）：
 *   - 类型检查：node ./node_modules/typescript/bin/tsc -b（与 `npm run typecheck` 同一条命令；
 *     必须 -b——根 tsconfig 是 solution 引用式，裸 --noEmit 假绿）。
 *   - cargo check --manifest-path src-tauri/Cargo.toml：只在 --cargo 时跑。默认不跑，原因：冷构建常超十分钟，
 *     预检等不起；全量 cargo test 属于提交前验证门，不属于本脚本。
 *   全量前端测试与 Rust 测试（vitest run / cargo test）是提交前验证门与评审工具预检的事，本脚本不跑。
 *   文档类检查不在这里重复：文档引用与作废说法由 scripts/check-doc-refs.mjs、scripts/check-stale-doc-phrases.mjs
 *   管（推 master 时 pre-push 自动跑）；打包产物由 scripts/e2e/check-not-bundled.mjs 管（构建时跑）。
 *
 * 扫描报告：每条扫描的违规按基线与改动范围分三类——
 *   - 新违规：签名不在基线里。评审前就要处置，进退出码。
 *   - 本版触碰：在基线里，且带了 --range 时，这一行落在该范围改动过的行上（file-size 这类整文件级的
 *     违规看文件在不在改动过的文件里）。只提示评审去定性，不影响退出码。
 *   - 存量：其余。只报条数，不逐条列（逐条清单看 `npm run guard` 与基线）。
 * 每条检查防什么，看检查模块的文件头与约束登记表（scripts/guard/constraints.mjs）。
 *
 * 另保留一个不进守卫的提醒：git status 里未跟踪、且不在 docs/ 下的临时文件，列出来提示确认不是
 * 遗留的临时脚本（不影响退出码）。
 *
 * 约束登记表每条的「出处」运行时核对（和 scripts/guard/run.mjs 一样调 sectionRefProblem）：
 * 文档改了章节、登记表没跟，在这里现形。
 *
 * 用法（仓库根目录）：
 *   node scripts/review-precheck.mjs [--no-typecheck] [--cargo] [--range <git 范围>]
 * 退出码：0 = 工具预检全过、没有新违规、出处都对得上；1 = 工具预检失败、有新违规或出处对不上
 *        （本版触碰只提示定性，不进退出码）；2 = 脚本自己出错。
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONSTRAINTS } from "./guard/constraints.mjs";
import { classify, listChecks, readBaseline, runCheck } from "./guard/scans.mjs";
import { sectionRefProblem } from "./lib/doc-scan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[review-precheck]";
const NODE = process.execPath;
const CHECKS_DIR = path.join(ROOT, "scripts", "guard", "checks");

const argv = process.argv.slice(2);
const runTypecheck = !argv.includes("--no-typecheck");
const runCargo = argv.includes("--cargo");
const range = argv.includes("--range") ? argv[argv.indexOf("--range") + 1] : null;

/** 跑一条命令，返回 { status, text }。 */
function sh(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return { status: r.status, text: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}
const git = (args) => sh("git", args).text;

/** --range 给出时：每个文件里「本版触碰（新增/改写）」的行号集合，以及范围里新增的文件。 */
function rangeInfo(rng) {
  const touched = new Map();
  const added = new Set();
  const diff = git(["diff", "--unified=0", rng, "--", "src", "src-tauri/src"]);
  let cur = null;
  let newLine = 0;
  for (const line of diff.split("\n")) {
    const f = /^\+\+\+ b\/(.+)$/.exec(line);
    if (f) {
      cur = f[1];
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && cur) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (cur && line.startsWith("+") && !line.startsWith("+++")) {
      if (!touched.has(cur)) touched.set(cur, new Set());
      touched.get(cur).add(newLine);
      newLine += 1;
    }
  }
  for (const line of git(["diff", "--name-only", "--diff-filter=A", rng, "--", "src", "src-tauri/src"]).split("\n")) {
    if (line.trim()) added.add(line.trim());
  }
  return { touched, added };
}

/** 本版触碰判定：带行号的违规看这一行在不在触碰行里；整文件级的（line 0）看文件在不在改动过的文件里。 */
function isTouched(v, rangeData) {
  if (v.line > 0) return rangeData.touched.get(v.file)?.has(v.line) ?? false;
  return rangeData.touched.has(v.file) || rangeData.added.has(v.file);
}

async function main() {
  let failed = false;
  const rangeData = range ? rangeInfo(range) : null;

  // 约束登记表的出处：写成章节引用的，编号和标题要和现文对得上——文档改了章节、登记表没跟，就在这里现形
  for (const c of CONSTRAINTS) {
    const problem = sectionRefProblem(ROOT, c.出处);
    if (problem) {
      failed = true;
      console.log(`${TAG} ${c.id} 的出处对不上：${problem}（登记表里写的是 ${c.出处}）`);
    }
  }

  // 工具预检
  if (runTypecheck) {
    const t = sh(NODE, ["./node_modules/typescript/bin/tsc", "-b"]);
    const clean = t.status === 0;
    if (!clean) failed = true;
    console.log(`[工具预检] 类型检查 tsc -b → ${clean ? "过" : `失败（退出码 ${t.status}）`}`);
    if (!clean) console.log(t.text.split("\n").filter((l) => l.includes("error TS")).slice(0, 20).join("\n"));
  } else {
    console.log("[工具预检] 类型检查 tsc -b → 跳过（--no-typecheck）");
  }
  if (runCargo) {
    const t = sh("cargo", ["check", "--manifest-path", "src-tauri/Cargo.toml"]);
    const clean = t.status === 0;
    if (!clean) failed = true;
    console.log(`[工具预检] cargo check → ${clean ? "过" : `失败（退出码 ${t.status}）`}`);
    if (!clean) console.log(t.text.split("\n").filter((l) => l.includes("error")).slice(0, 20).join("\n"));
  } else {
    console.log("[工具预检] cargo check → 跳过（默认不跑，冷构建常超十分钟；要跑加 --cargo）");
  }
  if (rangeData && rangeData.touched.size === 0 && rangeData.added.size === 0) {
    console.log(`${TAG} 警告：--range ${range} 的 diff 里没有 src / src-tauri/src 的改动——范围写对了吗？`);
  }

  // 扫描报告：跑约束登记表里 scan 守卫的检查，按基线 + 改动范围分新违规 / 本版触碰 / 存量
  const scanTargets = [...new Set(CONSTRAINTS.filter((c) => c.guard?.kind === "scan").map((c) => c.guard.target))];
  const checks = listChecks(CHECKS_DIR);
  const baseline = readBaseline(ROOT);
  baseline.scans ??= {};
  let newTotal = 0;
  let touchedTotal = 0;
  let stockTotal = 0;
  for (const id of scanTargets) {
    const check = checks.find((c) => c.id === id);
    if (!check) {
      failed = true;
      console.log(`${TAG} 约束登记表指向的检查 ${id} 不在 scripts/guard/checks/ 下`);
      continue;
    }
    const violations = await runCheck(check, ROOT);
    const { newOnes, stock } = classify(violations, baseline.scans[id]?.sigs);
    const touchedList = rangeData ? stock.filter((v) => isTouched(v, rangeData)) : [];
    const stockCount = stock.length - touchedList.length;
    newTotal += newOnes.length;
    touchedTotal += touchedList.length;
    stockTotal += stockCount;
    if (newOnes.length) failed = true;
    console.log(`[扫描] ${id} → 新违规 ${newOnes.length} 处，本版触碰 ${touchedList.length} 处，存量 ${stockCount} 处`);
    for (const v of newOnes.slice(0, 30)) console.log(`    ${v.file}${v.line ? `:${v.line}` : ""}  ${v.message}`);
    if (newOnes.length > 30) console.log(`    ……另有 ${newOnes.length - 30} 条新违规`);
    for (const v of touchedList.slice(0, 15)) console.log(`    [本版触碰] ${v.file}${v.line ? `:${v.line}` : ""}  ${v.message}`);
    if (touchedList.length > 15) console.log(`    ……另有 ${touchedList.length - 15} 条本版触碰`);
  }

  // 未跟踪的临时文件：不在 docs/ 下的，提醒确认不是遗留的临时脚本（不影响退出码）
  const untracked = [];
  for (const line of git(["status", "--porcelain"]).split("\n")) {
    const m = /^\?\?\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const p = m[1].replace(/^"|"$/g, "").replace(/\\/g, "/");
    if (!p.startsWith("docs/")) untracked.push(p);
  }
  console.log(`[扫描] 未跟踪的临时文件 → ${untracked.length} 处`);
  for (const p of untracked) console.log(`    ${p}  —— 确认不是遗留的临时脚本`);

  const parts = [`扫描报告：新违规 ${newTotal} 处，本版触碰 ${touchedTotal} 处，存量 ${stockTotal} 处`];
  if (range) parts.push(`范围 ${range} 触碰文件 ${rangeData.touched.size} 个，新增文件 ${rangeData.added.size} 个`);
  console.log(`${TAG} ${parts.join("；")}。有输出 ≠ 违规：逐条人工定性后再定 P 级。`);
  return failed ? 1 : 0;
}

try {
  process.exit(await main());
} catch (e) {
  console.error(`${TAG} 脚本出错：${e?.stack || e}`);
  process.exit(2);
}

#!/usr/bin/env node
/**
 * 架构守卫统一入口：按约束登记表（`scripts/guard/constraints.mjs`）逐条跑守卫，报过没过。
 *
 * 用法：
 *   node scripts/guard/run.mjs                  # 扫描检查 + 脚本守卫 + 前端守卫测试（一次 npx vitest run）
 *   node scripts/guard/run.mjs --with-rust      # 再加 Rust 守卫（要编译，慢；pre-push 另有 cargo test 一步）
 *   node scripts/guard/run.mjs --only <检查名>  # 只跑一个扫描检查（名字 = scripts/guard/checks/ 下的文件名）
 *   node scripts/guard/run.mjs --update-baseline  # 把当前的全部违规记成存量（修掉一批之后调小时用）
 *
 * 输出：
 *   1. 每条约束一行：编号 / 状态 / 守卫方式 / 过了没过；没有守卫的约束单列「靠评审」一节。
 *   2. 扫描检查分两栏：新违规（不在基线里的，逐条列 文件:行 和一句话）、存量违规（在基线里的，只报条数）。
 *
 * 退出码：0 = 守卫测试全过、没有新违规；1 = 有守卫测试没过，或有新违规；2 = 脚本自己出错。
 *
 * 存量基线 `scripts/guard/baseline.json`：
 *   - 扫描检查记「稳定签名」（文件 + 归一化后的那一行文字），不记行号——行号一变不会把存量翻成新违规；
 *   - migration-protection 记每个库当前的版本号、迁移条数（迁移框架另记条目 id 清单），比基线小才报；
 *   - --update-baseline 按**当前实际的违规**重写基线（只增不减的基线会变成垃圾桶），并打印新记/移除的条数。
 *
 * 怎么加一条新检查：
 *   1. 在 `scripts/guard/checks/` 下新建模块，导出 `run(root)`，返回违规数组 `{ file, line, message, sig }`
 *      （file 是仓库相对路径；sig 用 `scripts/guard/lib.mjs` 的 lineSig 造稳定签名）；
 *   2. 在 `scripts/guard/constraints.mjs` 登记约束，guard 写 `{ kind: "scan", target: "<检查名>" }`；
 *   3. 跑一遍 `--update-baseline` 把存量记下来（如果一上来就干净，基线会是空数组，也记下来）。
 *   文件头注释写清它在防什么、怎么判、哪些文件不查及为什么。
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { CONSTRAINTS } from "./constraints.mjs";
import { sectionRefProblem } from "../lib/doc-scan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BASELINE = path.join(ROOT, "scripts", "guard", "baseline.json");
const CHECKS_DIR = path.join(ROOT, "scripts", "guard", "checks");
const TAG = "[guard]";

/** 构建期脚本：产物不在时必失败，默认不跑（由 scripts/build.mjs 在打包时调用）。 */
const BUILD_ONLY_SCRIPTS = new Map([["scripts/e2e/check-not-bundled.mjs", "打包守卫查的是构建产物，dist 缺失时必失败——由 scripts/build.mjs 在打包时调用"]]);

/** 扫描检查里基线按「库的版本号/条数」记、没有签名概念的一个；其余检查基线都记签名清单。 */
const SNAPSHOT_CHECK = "migration-protection";

const args = process.argv.slice(2);
const withRust = args.includes("--with-rust");
const updateBaseline = args.includes("--update-baseline");
const onlyIdx = args.indexOf("--only");
const onlyName = onlyIdx !== -1 ? args[onlyIdx + 1] : null;

/** 读基线；没有文件就当空基线（所有违规都是新违规）。 */
function readBaseline() {
  try {
    return JSON.parse(readFileSync(BASELINE, "utf8"));
  } catch {
    return { version: 1, scans: {}, migrations: {} };
  }
}

function loadChecks() {
  const names = readdirSync(CHECKS_DIR).filter((n) => n.endsWith(".mjs")).sort();
  const checks = [];
  for (const name of names) {
    const id = name.replace(/\.mjs$/, "");
    const mod = import(pathToFileURL(path.join(CHECKS_DIR, name)).href);
    checks.push({ id, mod });
  }
  if (onlyName && !checks.some((c) => c.id === onlyName)) {
    throw new Error(`--only 的检查名不存在：${onlyName}（scripts/guard/checks/ 下有：${checks.map((c) => c.id).join("、")}）`);
  }
  return checks;
}

/** 跑一个扫描检查，返回违规数组；检查自己抛错按脚本出错处理（退出码 2）。 */
async function runCheck(check) {
  const mod = await check.mod;
  if (typeof mod.run !== "function") throw new Error(`检查模块 ${check.id} 没有导出 run(root)`);
  return mod.run(ROOT);
}

/** 前端守卫测试：所有 vitest 目标合并成一次调用；结果落在系统临时目录的 json 里，按文件报过没过。 */
function runVitest(targets) {
  const tmp = path.join(os.tmpdir(), "jishu-guard-vitest.json");
  const vitestBin = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
  const res = spawnSync(process.execPath, [vitestBin, "run", ...targets, "--reporter=json", `--outputFile=${tmp}`], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 20 * 60 * 1000,
    windowsHide: true,
  });
  let perFile = new Map();
  const launched = res.status !== null;
  if (launched) {
    try {
      const json = JSON.parse(readFileSync(tmp, "utf8"));
      for (const tr of json.testResults ?? []) {
        const rel = path.relative(ROOT, tr.name).replace(/\\/g, "/");
        perFile.set(rel, tr.status === "passed");
      }
    } catch {
      // json 没落下来：按整体退出码兜底，逐文件标「未判定」
      perFile = new Map();
    }
  }
  try {
    rmSync(tmp, { force: true });
  } catch {
    /* 临时文件删不掉就算了 */
  }
  return { perFile, exitCode: res.status, launched };
}

/** 跑一个外部命令，返回退出码；stdout/stderr 收着不刷屏。 */
function runCmd(cmd, args2) {
  const res = spawnSync(cmd, args2, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return res.status;
}

async function main() {
  const baseline = readBaseline();
  baseline.scans ??= {};
  baseline.migrations ??= {};
  const checks = loadChecks();
  const selected = onlyName ? checks.filter((c) => c.id === onlyName) : checks;

  // ── 扫描检查 ──
  const scanResults = new Map(); // 检查名 → { violations, newOnes, staleCount, error }
  let failed = false;
  let broken = false;
  for (const check of selected) {
    try {
      const violations = await runCheck(check);
      const mod = await check.mod;
      if (check.id === SNAPSHOT_CHECK) {
        // 这个检查没有存量概念：违规都是真问题；基线记的是各库的版本号与条数
        scanResults.set(check.id, { violations, newOnes: violations, staleCount: 0, snapshot: mod.snapshot?.(ROOT) ?? {} });
        if (violations.length) failed = true;
      } else {
        const old = new Set(baseline.scans[check.id]?.sigs ?? []);
        const newOnes = violations.filter((v) => !old.has(v.sig));
        scanResults.set(check.id, { violations, newOnes, staleCount: violations.length - newOnes.length });
        if (newOnes.length) failed = true;
      }
    } catch (e) {
      scanResults.set(check.id, { error: e?.message || String(e) });
      broken = true;
    }
  }

  // ── 前端守卫测试（--only 时不跑）──
  let vitest = null;
  const vitestTargets = [...new Set(CONSTRAINTS.filter((c) => c.guard?.kind === "vitest").map((c) => c.guard.target))];
  if (!onlyName) {
    vitest = runVitest(vitestTargets);
    if (!vitest.launched) {
      console.error(`${TAG} 前端守卫测试没能启动（退出码 ${vitest.exitCode}）`);
      broken = true;
    } else if (vitest.exitCode !== 0) {
      failed = true;
    }
  }

  // ── 脚本守卫与 Rust 守卫（--only 时不跑）──
  const scriptResults = new Map(); // target → { exit, skipped, reason }
  const rustResults = new Map(); // 约束 id → { exit }
  if (!onlyName) {
    for (const c of CONSTRAINTS) {
      if (c.guard?.kind !== "script") continue;
      if (BUILD_ONLY_SCRIPTS.has(c.guard.target)) {
        scriptResults.set(c.guard.target, { skipped: true, reason: BUILD_ONLY_SCRIPTS.get(c.guard.target) });
        continue;
      }
      if (scriptResults.has(c.guard.target)) continue;
      const exit = runCmd("node", [c.guard.target]);
      scriptResults.set(c.guard.target, { exit });
      if (exit !== 0) failed = true;
    }
  }
  if (withRust && !onlyName) {
    for (const c of CONSTRAINTS) {
      const g = c.guard;
      if (!g || (g.kind !== "cargo" && g.kind !== "cargo-lib")) continue;
      const args2 = g.kind === "cargo"
        ? ["test", "--manifest-path", "src-tauri/Cargo.toml", "--test", g.target]
        : ["test", "--manifest-path", "src-tauri/Cargo.toml", "--lib", g.target];
      const exit = runCmd("cargo", args2);
      rustResults.set(c.id, { exit });
      if (exit !== 0) failed = true;
    }
  }

  // ── 登记表的出处：写成章节引用的，编号和标题要和现文对得上——文档改了章节、登记表没跟，就在这里现形 ──
  const sourceProblems = CONSTRAINTS.map((c) => ({ id: c.id, 出处: c.出处, problem: sectionRefProblem(ROOT, c.出处) })).filter((x) => x.problem);
  for (const s of sourceProblems) console.log(`${TAG} ${s.id} 的出处对不上：${s.problem}（登记表里写的是 ${s.出处}）`);
  if (sourceProblems.length) failed = true;

  // ── 输出：约束逐条 ──
  const mark = (ok) => (ok ? "过" : "不过");
  console.log(`── 约束登记表（${CONSTRAINTS.length} 条）──`);
  for (const c of CONSTRAINTS) {
    const g = c.guard;
    if (!g) {
      console.log(`${c.id}  ${c.状态}  （无守卫，见「靠评审」）`);
      continue;
    }
    let verdict;
    if (g.kind === "vitest") {
      const st = vitest?.perFile.get(g.target);
      verdict = !onlyName ? (st === undefined ? "未判定（看 vitest 整体退出码）" : mark(st)) : "未跑（--only 模式）";
    } else if (g.kind === "scan") {
      const r = scanResults.get(g.target);
      verdict = r?.error ? "检查出错" : r ? `${mark(r.newOnes.length === 0)}（新违规 ${r.newOnes.length}，存量 ${r.staleCount}）` : "未跑";
    } else if (g.kind === "script") {
      const r = scriptResults.get(g.target);
      verdict = r?.skipped ? "跳过（构建期才跑）" : r ? mark(r.exit === 0) : "未跑";
    } else {
      const r = rustResults.get(c.id);
      verdict = withRust && !onlyName ? mark(r?.exit === 0) : "未跑（--with-rust 才跑）";
    }
    console.log(`${c.id}  ${c.状态}  ${g.kind} ${g.target}  ${verdict}`);
  }

  // ── 输出：靠评审 ──
  const review = CONSTRAINTS.filter((c) => !c.guard);
  if (review.length && !onlyName) {
    console.log(`── 靠评审（无守卫，${review.length} 条）──`);
    for (const c of review) console.log(`${c.id}  ${c.规则}`);
  }

  // ── 输出：扫描检查明细 ──
  for (const [id, r] of scanResults) {
    if (r.error) {
      console.log(`── [${id}] 检查出错误 ──\n${r.error}`);
      continue;
    }
    if (id === SNAPSHOT_CHECK) {
      console.log(`── [${id}] 违规 ${r.violations.length} 条（这个检查没有存量：版本号/条数比基线小即违规）──`);
    } else {
      console.log(`── [${id}] 新违规 ${r.newOnes.length} 条，存量违规 ${r.staleCount} 条 ──`);
    }
    for (const v of r.newOnes.slice(0, 200)) console.log(`  ${v.file}:${v.line}  ${v.message}`);
    if (r.newOnes.length > 200) console.log(`  ……其余 ${r.newOnes.length - 200} 条略`);
  }

  // ── 更新基线 ──
  if (updateBaseline) {
    let addedTotal = 0;
    let removedTotal = 0;
    for (const check of selected) {
      const r = scanResults.get(check.id);
      if (!r || r.error) continue;
      if (check.id === SNAPSHOT_CHECK) {
        baseline.migrations = r.snapshot;
        console.log(`${TAG} migration-protection 的基线已按当前状态重写（各库版本号与迁移条数）`);
        continue;
      }
      const now = [...new Set(r.violations.map((v) => v.sig))].sort();
      const old = baseline.scans[check.id]?.sigs ?? [];
      addedTotal += now.filter((s) => !old.includes(s)).length;
      removedTotal += old.filter((s) => !now.includes(s)).length;
      baseline.scans[check.id] = { sigs: now };
    }
    console.log(`${TAG} 基线更新：新记进存量 ${addedTotal} 条，从存量里移除 ${removedTotal} 条`);
    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  }

  if (broken) {
    console.log(`${TAG} 结论：脚本出错（退出码 2）`);
    return 2;
  }
  console.log(`${TAG} 结论：${failed ? "有守卫没过或有新违规（退出码 1）" : "全过，没有新违规（退出码 0）"}`);
  return failed ? 1 : 0;
}

try {
  process.exit(await main());
} catch (e) {
  console.error(`${TAG} 脚本出错：${e?.stack || e}`);
  process.exit(2);
}

/**
 * pi 上游合并后的「内置钉版 × 宿主兼容」复核（v0.10.3 需求33：上游合并流程在推送 fork 之前的强制复核步）。
 *
 * 背景（D5 排查报告，不入库的问题档案）：
 * 内置清单 `builtin.json` 钉的 pi-subagents@0.72.0 硬性要求宿主 pi-agent-core 导出 `./node`，
 * 而 fork 自 release_v1.1.0-13（2026-10-08 合并上游 v1.1.0）起跟上游一样没有这条导出。
 * 合并流程里没有任何「合并后复核内置钉版」的步骤，于是 0.72.0 × 1.8.0-15 这个注定不兼容的
 * 组合一路发到用户机器上，后台派单（async: true）在启动前被 pi-subagents 预检静默拒绝
 * （`Background children require the host npm package …`）——没有报错横幅、扩展装得齐、
 * 能装载，「突然不能用」。本脚本是这道闸：**升 pi 必复核内置钉版，不过就停。**
 *
 * 做两件事：
 *   ① 宿主兼容探针：对宿主根（默认 = 合并后的 fork 树）跑 pi-subagents 清单钉版自带的
 *      `resolveHostPeerAliases`（node 直接 import 钉版包里的 runner-aliases.js），
 *      任一别名解析不到 → 退出码 1。runner-aliases 的查找顺序：
 *      --runner-aliases 显式路径 > --agent-home 里与钉版同版本的实装 > npm pack 钉版临时解包。
 *   ② 五账对账（A/B/C/D 四本账，合并期能看到的）：清单钉版（A）vs agent-home 实装（D）、
 *      池 package.json（C）、settings.json 注册串（B）。**实装（D）低于钉版（A）→ 退出码 1**
 *      （自愈 / 完整性修复链会把它降回去）；D 高于 A 视为手动更新领先（v0.10.0 需求13 的
 *      「只升不降」语义，合法）→ 报告但不拦。没给 --agent-home 就跳过这一半并说明。
 *   另外逐条 `npm view <pkg>@<ver>` 核对钉版在源上真的可下（D5 曾核实过「钉版下不到」的猜想不成立，
 *      猜想，这里把它变成例行断言）；--skip-npm 可跳过。
 *
 * 用法：
 *   node scripts/pi-upgrade/recheck-builtin-pins.mjs --fork third_party/pi \
 *     [--builtin src-tauri/resources/extensions/builtin.json] \
 *     [--host-root <含 packages/coding-agent 的宿主根，默认=--fork>] \
 *     [--runner-aliases <runner-aliases.js>] [--agent-home <~/.jishu-agent>] \
 *     [--skip-npm] [--json <报告输出路径>]
 *
 * 自测：`node scripts/pi-upgrade/recheck-builtin-pins.selftest.mjs`
 * （合成假宿主跑红 / 跑绿——隔离环境里翻转「宿主缺 / 不缺 ./node 导出」，复现 D5 的病灶与修复）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { safeRemoveSync } from "../lib/safe-delete.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function fail(message) {
  console.error(`[recheck-pins] ${message}`);
  process.exit(1);
}

function usage() {
  console.error(
    "用法：node scripts/pi-upgrade/recheck-builtin-pins.mjs --fork <third_party/pi> [--builtin <builtin.json>] [--host-root <宿主根>] [--runner-aliases <runner-aliases.js>] [--agent-home <agent 目录>] [--skip-npm] [--json <输出>]",
  );
  process.exit(2);
}

// ── 极简版本比较（钉版是精确 x.y.z / x.y.z-suffix，够用即可）──────────
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/;

export function parseVersion(text) {
  const m = VERSION_RE.exec(String(text ?? "").trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), suffix: m[4] ?? "", raw: String(text).trim() };
}

/** a < b 时返回 true。数字段逐段比；数字段相等时带后缀 < 不带（semver 约定），后缀之间按字符串比。 */
export function versionLt(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return false; // 解析不了的不比，交给别的断言
  for (const key of ["major", "minor", "patch"]) {
    if (va[key] !== vb[key]) return va[key] < vb[key];
  }
  if (va.suffix === vb.suffix) return false;
  if (va.suffix === "") return false; // 1.8.0 > 1.8.0-15
  if (vb.suffix === "") return true;
  return va.suffix < vb.suffix;
}

/** 解析 builtin.json 里的钉版。清单必须是 `npm:<pkg>@<精确版本>`——范围 / dist-tag 一律拒绝（hub 从不用 dist-tag / latest，D5 核过）。 */
export function parseBuiltinPins(builtinPath) {
  if (!existsSync(builtinPath)) fail(`找不到内置清单：${builtinPath}`);
  let list;
  try {
    list = JSON.parse(readFileSync(builtinPath, "utf-8"));
  } catch (error) {
    return fail(`内置清单不是合法 JSON：${builtinPath}（${error.message}）`);
  }
  if (!Array.isArray(list)) fail(`内置清单应为数组：${builtinPath}`);
  const pins = [];
  const problems = [];
  for (const entry of list) {
    const source = entry?.source ?? "";
    const m = /^npm:(.+?)@(.+)$/.exec(source);
    if (!m) {
      problems.push(`source 不是 npm:<pkg>@<version> 形状：${JSON.stringify(source)}`);
      continue;
    }
    const [, pkg, version] = m;
    if (!parseVersion(version)) {
      problems.push(`钉版不是精确版本（拒绝 ^ ~ 区间 / dist-tag / latest）：${source}`);
      continue;
    }
    pins.push({ pkg, version, dir: entry.dir ?? pkg, display: entry.display ?? pkg });
  }
  if (problems.length > 0) fail(`内置清单有 ${problems.length} 条不合格的钉版，先修清单再合并：\n  ${problems.join("\n  ")}`);
  if (pins.length === 0) fail(`内置清单里一条钉版都没有：${builtinPath}`);
  return pins;
}

/** import 钉版包里的 runner-aliases.js，对宿主根跑 resolveHostPeerAliases。返回 { aliases, missing }。 */
export async function probeHostAliases(runnerAliasesPath, hostRoot) {
  if (!existsSync(runnerAliasesPath)) fail(`找不到 runner-aliases.js：${runnerAliasesPath}`);
  const codingAgent = join(hostRoot, "packages", "coding-agent");
  if (!existsSync(join(codingAgent, "package.json"))) {
    fail(`宿主根里没有 packages/coding-agent/package.json：${hostRoot}`);
  }
  let mod;
  try {
    mod = await import(pathToFileURL(runnerAliasesPath).href);
  } catch (error) {
    fail(`runner-aliases.js 导入失败：${runnerAliasesPath}\n${error?.stack || error}`);
  }
  if (typeof mod.resolveHostPeerAliases !== "function") {
    fail(`${runnerAliasesPath} 没有导出 resolveHostPeerAliases——不是 pi-subagents 的 runner-aliases 模块？`);
  }
  return mod.resolveHostPeerAliases(codingAgent);
}

/** 在解包目录里找 runner-aliases.js（新版可能只发 dist，逐个候选位置找）。 */
function findRunnerAliasesIn(dir) {
  const candidates = [
    join(dir, "package", "src", "runs", "background", "runner-aliases.js"),
    join(dir, "package", "dist", "runs", "background", "runner-aliases.js"),
    join(dir, "src", "runs", "background", "runner-aliases.js"),
    join(dir, "dist", "runs", "background", "runner-aliases.js"),
  ];
  for (const p of candidates) if (existsSync(p)) return p;
  // 兜底：整目录按文件名搜（浅两层）
  const walk = (root, depth) => {
    if (depth > 3) return null;
    for (const item of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, item.name);
      if (item.isFile() && item.name === "runner-aliases.js") return full;
      if (item.isDirectory()) {
        const hit = walk(full, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(dir, 0);
}

/** 拿到清单钉版对应的 runner-aliases.js：显式 > agent-home 同版实装 > npm pack 临时解包。 */
export function resolveRunnerAliases({ pin, explicit, agentHome }) {
  if (explicit) return { path: resolve(explicit), origin: "--runner-aliases 显式路径" };
  if (agentHome) {
    const installedPkg = join(agentHome, "agent", "npm", "node_modules", ...pin.pkg.split("/"));
    const installedManifest = join(installedPkg, "package.json");
    if (existsSync(installedManifest)) {
      const installedVersion = JSON.parse(readFileSync(installedManifest, "utf-8")).version;
      if (installedVersion === pin.version) {
        const hit = findRunnerAliasesIn(installedPkg);
        if (hit) return { path: hit, origin: `agent-home 实装（版本一致 ${installedVersion}）` };
      } else {
        console.log(`[recheck-pins] agent-home 里的 pi-subagents 是 ${installedVersion}，与钉版 ${pin.version} 不同——改用 npm pack 取钉版原件。`);
      }
    }
  }
  const work = mkdtempSync(join(tmpdir(), "recheck-pins-pack-"));
  console.log(`[recheck-pins] npm pack ${pin.pkg}@${pin.version} → ${work}`);
  const packed = spawnSync("npm", ["pack", `${pin.pkg}@${pin.version}`, "--pack-destination", work], {
    encoding: "utf-8",
    timeout: 120_000,
    shell: process.platform === "win32",
  });
  if (packed.status !== 0) {
    safeRemoveSync(work, { roots: [tmpdir()], origin: "recheck-builtin-pins npm pack 临时解包", permanent: true });
    fail(`npm pack ${pin.pkg}@${pin.version} 失败（退出码 ${packed.status}）：\n${packed.stderr?.slice(-800)}`);
  }
  const tarballName = (packed.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1);
  const tarball = tarballName ? join(work, tarballName) : null;
  if (!tarball || !existsSync(tarball)) {
    safeRemoveSync(work, { roots: [tmpdir()], origin: "recheck-builtin-pins npm pack 临时解包", permanent: true });
    fail(`npm pack 没有产出 tarball：${packed.stdout?.slice(-200)}`);
  }
  const extract = spawnSync(process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar", ["-xf", tarball, "-C", work], { encoding: "utf-8", timeout: 120_000 });
  if (extract.status !== 0) {
    safeRemoveSync(work, { roots: [tmpdir()], origin: "recheck-builtin-pins npm pack 临时解包", permanent: true });
    fail(`钉版 tarball 解包失败：${tarball}\n${extract.stderr?.slice(-500)}`);
  }
  const hit = findRunnerAliasesIn(work);
  if (!hit) {
    safeRemoveSync(work, { roots: [tmpdir()], origin: "recheck-builtin-pins npm pack 临时解包", permanent: true });
    fail(`钉版 ${pin.pkg}@${pin.version} 的包里找不到 runner-aliases.js——这个版本可能已经不再携带后台派生预检（检查后再决定本闸是否适配）。`);
  }
  return { path: hit, origin: `npm pack 钉版原件（临时目录 ${work}，进程退出时随报告删除）`, work };
}

/** 读 agent-home 的 B/C/D 三本账（读不到就返回 undefined，由调用方决定严不严）。 */
export function readAgentHomeAccounts(agentHome, pkg) {
  const rel = (...parts) => join(agentHome, ...parts);
  const installedManifest = rel("agent", "npm", "node_modules", ...pkg.split("/"), "package.json");
  const poolManifest = rel("agent", "npm", "package.json");
  const settings = rel("agent", "settings.json");
  const readJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf-8")) : undefined);
  const pool = readJson(poolManifest);
  const settingsJson = readJson(settings);
  return {
    installed: readJson(installedManifest)?.version, // D 实装
    poolRange: pool?.dependencies?.[pkg], // C 池账本
    registered: (settingsJson?.packages ?? []).find((s) => typeof s === "string" && new RegExp(`^npm:${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}@`).test(s)), // B 注册串
  };
}

function npmHasVersion(pkg, version) {
  const probe = spawnSync("npm", ["view", `${pkg}@${version}`, "version", "--json"], { encoding: "utf-8", timeout: 60_000, shell: process.platform === "win32" });
  if (probe.status !== 0) return { ok: false, detail: `npm view 失败（退出码 ${probe.status}）：${probe.stderr?.slice(-300)}` };
  const returned = String(probe.stdout ?? "").trim().replace(/^"|"$/g, "");
  return { ok: returned === version, detail: `npm 返回 ${returned}` };
}

// ── CLI 入口（仅直接运行时执行；被 selftest import 时只取导出的函数）──
const args = process.argv.slice(2);
function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const hasFlag = (name) => args.includes(name);

async function main() {
  const scriptDir = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const repoRoot = resolve(scriptDir, "..", "..");
  const forkRoot = resolve(argValue("--fork") ?? join(repoRoot, "third_party", "pi"));
  const builtinPath = resolve(argValue("--builtin") ?? join(repoRoot, "src-tauri", "resources", "extensions", "builtin.json"));
  const hostRoot = resolve(argValue("--host-root") ?? forkRoot);
  const agentHome = argValue("--agent-home") ? resolve(argValue("--agent-home")) : undefined;
  const skipNpm = hasFlag("--skip-npm");
  const jsonOut = argValue("--json");
  if (hasFlag("--help")) usage();

const report = { builtin: builtinPath, fork: forkRoot, hostRoot, pins: [], probe: null, accounts: [], npm: [], verdict: null };

console.log(`[recheck-pins] 内置清单：${builtinPath}`);
const pins = parseBuiltinPins(builtinPath);
console.log(`[recheck-pins] 钉版 ${pins.length} 条：${pins.map((p) => `${p.pkg}@${p.version}`).join("、")}`);
report.pins = pins.map(({ pkg, version }) => ({ pkg, version }));

const subagentsPin = pins.find((p) => p.pkg === "pi-subagents");
if (!subagentsPin) {
  fail("内置清单里没有 pi-subagents——后台派生预检闸失去对象。若内置清单已不再钉 pi-subagents，请同步修订本脚本与本闸的适用范围（PI_CHANGE.MD）。");
}

// ① 宿主兼容探针
const aliases = resolveRunnerAliases({ pin: subagentsPin, explicit: argValue("--runner-aliases"), agentHome });
console.log(`[recheck-pins] runner-aliases 来源：${aliases.origin}\n  ${aliases.path}`);
const probe = await probeHostAliases(aliases.path, hostRoot);
const hostVersion = JSON.parse(readFileSync(join(hostRoot, "packages", "coding-agent", "package.json"), "utf-8"));
report.probe = { runnerAliases: aliases.path, host: `${hostRoot}（pi ${hostVersion.version}）`, missing: probe.missing, resolved: Object.keys(probe.aliases).length };
console.log(`[recheck-pins] 宿主：${hostRoot}（pi ${hostVersion.version}）`);
console.log(`[recheck-pins] 探针：${Object.keys(probe.aliases).length} 条别名解析成功${probe.missing.length > 0 ? `，${probe.missing.length} 条缺失` : "，无缺失"}`);
for (const missing of probe.missing) console.log(`  MISSING  ${missing}`);
if (aliases.work) safeRemoveSync(aliases.work, { roots: [tmpdir()], origin: "recheck-builtin-pins npm pack 临时解包", permanent: true });

// ② 五账对账（--agent-home 才做；D < A 一票停）
if (agentHome) {
  console.log(`[recheck-pins] 五账对账（A 清单钉版 vs B/C/D，agent-home：${agentHome}）`);
  for (const pin of pins) {
    const account = readAgentHomeAccounts(agentHome, pin.pkg);
    let verdict = "ok";
    if (account.installed === undefined) {
      verdict = "absent"; // agent-home 还没装这个内置包（新机器 / 尚未自愈）——报告，不拦合并
    } else if (versionLt(account.installed, pin.version)) {
      verdict = "stale"; // 实装低于钉版：自愈 / 修复链会把它降回钉版，合并期就该停
    } else if (account.installed !== pin.version) {
      verdict = "manual-ahead"; // 手动更新领先：合法（v0.10.0 需求13 只升不降），报告即可
    }
    report.accounts.push({ pkg: pin.pkg, pin: pin.version, ...account, verdict });
    console.log(`  ${pin.pkg}  A=${pin.version}  D=${account.installed ?? "未装"}  C=${account.poolRange ?? "—"}  B=${account.registered ?? "—"}  → ${verdict}`);
  }
  const stale = report.accounts.filter((a) => a.verdict === "stale");
  if (stale.length > 0) {
    report.verdict = "fail:stale-accounts";
    writeReport(jsonOut, report);
    fail(`五账对账不过：${stale.map((a) => a.pkg).join("、")} 实装低于清单钉版（自愈 / 修复链会降版本），先在开发机把 agent-home 装到钉版或按流程手动更新，再合并。`);
  }
} else {
  console.log("[recheck-pins] 未给 --agent-home，跳过五账对账（只做宿主兼容探针）。");
}

// ③ 钉版在源上可下（npm view）
if (!skipNpm) {
  for (const pin of pins) {
    const check = npmHasVersion(pin.pkg, pin.version);
    report.npm.push({ pkg: pin.pkg, version: pin.version, ...check });
    console.log(`[recheck-pins] npm 源核对 ${pin.pkg}@${pin.version} → ${check.ok ? "可下" : `不可下（${check.detail}）`}`);
  }
} else {
  console.log("[recheck-pins] --skip-npm：跳过 npm 源核对。");
}

const npmBad = report.npm.filter((n) => !n.ok);
if (probe.missing.length > 0) {
  report.verdict = "fail:host-incompatible";
  writeReport(jsonOut, report);
  fail(
    `宿主兼容探针不过：清单钉的 pi-subagents@${subagentsPin.version} 需要 ${probe.missing.join("、")}，宿主 pi ${hostVersion.version} 不提供。\n` +
      `升 pi 必复核内置钉版：要么升级内置钉版到兼容版本（核对工具形态没变），要么在 fork 里补齐宿主能力并记录到 PI_CHANGE.MD。合并流程在此停止。`,
  );
}
if (npmBad.length > 0) {
  report.verdict = "fail:npm-unavailable";
  writeReport(jsonOut, report);
  fail(`钉版在 npm 源上不可下：${npmBad.map((n) => `${n.pkg}@${n.version}`).join("、")}。合并流程在此停止。`);
}
report.verdict = "ok";
writeReport(jsonOut, report);
console.log("[recheck-pins] 复核通过：内置钉版与宿主兼容，五账（如启用）无降版本风险。");
}

function writeReport(jsonOut, report) {
  if (!jsonOut) return;
  try {
    writeFileSync(resolve(jsonOut), JSON.stringify(report, null, 1), "utf-8");
  } catch (error) {
    console.error(`[recheck-pins] 报告写不进 ${jsonOut}：${error.message}`);
  }
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isMain) await main();

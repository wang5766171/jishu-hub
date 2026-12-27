/**
 * recheck-builtin-pins 的自测：合成假宿主，把 D5 排查里的 E1/E2 翻转实验固化成用例。
 *
 *   E1（跑红）：假宿主的 pi-agent-core 只导出 "."（fork release_v1.1.0-13 起的真实状态），
 *              pi-subagents@0.72.0 的 resolveHostPeerAliases 必须恰好缺
 *              `@earendil-works/pi-agent-core/node` 一条——闸必须拦下（退出码 1）。
 *   E2（跑绿）：同一假宿主补上 "./node" 导出（+ dist/node.js）→ 缺失清零——闸放行（退出码 0）。
 *
 * runner-aliases.js 来源（优先级）：
 *   1. 环境变量 PI_UPGRADE_TEST_RUNNER_ALIASES 指定的文件（离线 / 本机复用）；
 *   2. 临时缓存目录里的 pi-subagents@0.72.0 解包副本（首次用 npm pack 拉取）。
 *
 * 用法：`node scripts/pi-upgrade/recheck-builtin-pins.selftest.mjs`（全过退出 0，任一不过退出 1）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { safeRemoveSync } from "../lib/safe-delete.mjs";
import { join, resolve } from "node:path";
import { probeHostAliases, versionLt } from "./recheck-builtin-pins.mjs";

const scriptPath = resolve(new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), "recheck-builtin-pins.mjs");
let failures = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    console.log(`  ✓ ${name}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${name}${detail ? ` —— ${detail}` : ""}`);
  }
};

/** 一个最小的假宿主包：<host>/node_modules/<pkg>/（package.json + exports 指到的文件）。 */
function writeFakePackage(hostRoot, pkg, exportsMap, files = {}) {
  const dir = join(hostRoot, "node_modules", ...pkg.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkg, version: "9.9.9", exports: exportsMap }, null, 1));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content ?? `export const stub = "${pkg}";\n`);
  }
}

/**
 * 合成假宿主（形状 = pi-runtime.zip 解压后的运行时布局：packages/coding-agent + 顶层 node_modules）。
 * withNodeExport=true 时给 pi-agent-core 补 "./node" 导出与 dist/node.js（E2 变体）。
 */
function buildFakeHost(withNodeExport) {
  const host = mkdtempSync(join(tmpdir(), "recheck-selftest-host-"));
  mkdirSync(join(host, "packages", "coding-agent"), { recursive: true });
  // 版本取 1.8.0-15：不匹配 ^0\.x → isPreChord=false → chord 两条别名也在必查清单里（同真实宿主）
  // 宿主自身的 "." 别名指向宿主包目录本身（findPeerPackageDir 命中 hostName === pkg），
  // 所以宿主清单也要有 exports 且 dist/index.js 真实存在（同真实 fork 构建后的形状）。
  writeFileSync(
    join(host, "packages", "coding-agent", "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0-15", exports: { ".": { import: "./dist/index.js" } } }, null, 1),
  );
  mkdirSync(join(host, "packages", "coding-agent", "dist"), { recursive: true });
  writeFileSync(join(host, "packages", "coding-agent", "dist", "index.js"), "");
  writeFakePackage(host, "@earendil-works/pi-coding-agent", { ".": "./dist/index.js" }, { "dist/index.js": "" });
  const agentCoreExports = withNodeExport
    ? { ".": { import: "./dist/index.js" }, "./node": { import: "./dist/node.js" }, "./package.json": "./package.json" }
    : { ".": { import: "./dist/index.js" }, "./package.json": "./package.json" };
  writeFakePackage(host, "@earendil-works/pi-agent-core", agentCoreExports, {
    "dist/index.js": "",
    ...(withNodeExport ? { "dist/node.js": "export const stub = \"node\";\n" } : {}),
  });
  writeFakePackage(host, "@earendil-works/pi-tui", { ".": "./dist/index.js" }, { "dist/index.js": "" });
  writeFakePackage(
    host,
    "@earendil-works/pi-ai",
    { ".": "./dist/index.js", "./compat": "./dist/compat.js", "./oauth": "./dist/oauth.js", "./providers/all": "./dist/providers/all.js" },
    { "dist/index.js": "", "dist/compat.js": "", "dist/oauth.js": "", "dist/providers/all.js": "" },
  );
  writeFakePackage(host, "typebox", { ".": "./dist/index.js", "./compile": "./dist/compile.js", "./value": "./dist/value.js" }, { "dist/index.js": "", "dist/compile.js": "", "dist/value.js": "" });
  writeFakePackage(host, "@earendil-works/chord", { ".": "./dist/index.js", "./context": "./dist/context.js" }, { "dist/index.js": "", "dist/context.js": "" });
  return host;
}

/** 拿 runner-aliases.js：环境变量 > 临时缓存里的 0.72.0 解包（首跑 npm pack）。 */
function obtainRunnerAliases(workDirs) {
  const fromEnv = process.env.PI_UPGRADE_TEST_RUNNER_ALIASES;
  if (fromEnv && existsSync(fromEnv)) return { path: fromEnv, origin: "env" };
  const cache = join(tmpdir(), "recheck-selftest-aliases-0.72.0");
  const cached = join(cache, "package", "src", "runs", "background", "runner-aliases.js");
  if (existsSync(cached)) return { path: cached, origin: "cache" };
  mkdirSync(cache, { recursive: true });
  console.log("  （首跑：npm pack pi-subagents@0.72.0 拉钉版原件进临时缓存）");
  const packed = spawnSync("npm", ["pack", "pi-subagents@0.72.0", "--pack-destination", cache], { encoding: "utf-8", timeout: 120_000, shell: process.platform === "win32" });
  if (packed.status !== 0) throw new Error(`npm pack 失败（退出码 ${packed.status}）：${packed.stderr?.slice(-400)}\n离线环境请设 PI_UPGRADE_TEST_RUNNER_ALIASES 指向本地 runner-aliases.js 后重跑。`);
  const tarball = join(cache, (packed.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1));
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const extract = spawnSync(tar, ["-xf", tarball, "-C", cache], { encoding: "utf-8", timeout: 120_000 });
  if (extract.status !== 0) throw new Error(`解包失败：${extract.stderr}`);
  workDirs.push(cache);
  return { path: cached, origin: "npm-pack" };
}

const workDirs = [];
try {
  const aliases = obtainRunnerAliases(workDirs);
  console.log(`runner-aliases：${aliases.path}（${aliases.origin}）`);

  // ── 单元：parseBuiltinPins 拒绝范围钉版 ──
  console.log("\n[1] parseBuiltinPins：范围 / dist-tag 钉版必须被拒绝");
  const badBuiltin = join(tmpdir(), `recheck-selftest-builtin-${Date.now()}.json`);
  workDirs.push(badBuiltin);
  writeFileSync(badBuiltin, JSON.stringify([{ source: "npm:pi-subagents@^0.72.0", dir: "pi-subagents" }]));
  const cliReject = spawnSync(process.execPath, [scriptPath, "--builtin", badBuiltin, "--host-root", tmpdir(), "--skip-npm"], { encoding: "utf-8", timeout: 60_000 });
  ok("npm:pi-subagents@^0.72.0 被拒（退出码 1）", cliReject.status === 1, `退出码 ${cliReject.status}，stderr：${cliReject.stderr?.slice(-200)}`);

  // ── 单元：versionLt ──
  console.log("\n[2] versionLt：钉版 vs 实装的比较口径");
  ok("0.72.0 < 0.90.0", versionLt("0.72.0", "0.90.0"));
  ok("4.5.3 不小于 4.3.0", !versionLt("4.5.3", "4.3.0"));
  ok("0.72.0 不小于 0.72.0", !versionLt("0.72.0", "0.72.0"));
  // semver 预发布序：带后缀 < 不带。实际对账里钉版/实装都是 npm 官方包版本（无 fork 后缀），这条只是口径边界。
  ok("1.8.0-15 小于 1.8.0（semver 预发布序）", versionLt("1.8.0-15", "1.8.0"));
  ok("1.8.0-15 小于 1.8.1", versionLt("1.8.0-15", "1.8.1"));

  // ── E1：假宿主缺 ./node → 探针红 + CLI 退出 1 ──
  console.log("\n[3] E1 跑红：假宿主（fork 1.1.0-13 起的真实 exports 形状）× 0.72.0 预检");
  const redHost = buildFakeHost(false);
  workDirs.push(redHost);
  const redProbe = await probeHostAliases(aliases.path, redHost);
  ok("恰好缺 1 条", redProbe.missing.length === 1, `实际缺失：${JSON.stringify(redProbe.missing)}`);
  ok("缺的是 @earendil-works/pi-agent-core/node", redProbe.missing[0] === "@earendil-works/pi-agent-core/node", `实际：${redProbe.missing[0]}`);
  ok("其余 12 条解析成功", Object.keys(redProbe.aliases).length === 12, `实际 ${Object.keys(redProbe.aliases).length} 条`);
  const redCli = spawnSync(
    process.execPath,
    [scriptPath, "--builtin", await writeGreenFixture(), "--host-root", redHost, "--runner-aliases", aliases.path, "--skip-npm", "--json", join(tmpdir(), "recheck-selftest-red.json")],
    { encoding: "utf-8", timeout: 60_000 },
  );
  ok("CLI 退出码 1（不过就停）", redCli.status === 1, `退出码 ${redCli.status}`);
  ok("报错点名 pi-agent-core/node 与「升 pi 必复核内置钉版」", /pi-agent-core\/node/.test(redCli.stderr ?? "") && /升 pi 必复核内置钉版/.test(redCli.stderr ?? ""));

  // ── E2：补上 ./node → 探针绿 + CLI 退出 0 ──
  console.log("\n[4] E2 跑绿：同一假宿主补 \"./node\" 导出（D5 §5 E2 的翻转）");
  const greenHost = buildFakeHost(true);
  workDirs.push(greenHost);
  const greenProbe = await probeHostAliases(aliases.path, greenHost);
  ok("缺失清零", greenProbe.missing.length === 0, `实际缺失：${JSON.stringify(greenProbe.missing)}`);
  ok("13 条别名全解析", Object.keys(greenProbe.aliases).length === 13, `实际 ${Object.keys(greenProbe.aliases).length} 条`);
  const greenCli = spawnSync(
    process.execPath,
    [scriptPath, "--builtin", await writeGreenFixture(), "--host-root", greenHost, "--runner-aliases", aliases.path, "--skip-npm", "--json", join(tmpdir(), "recheck-selftest-green.json")],
    { encoding: "utf-8", timeout: 60_000 },
  );
  ok("CLI 退出码 0（放行）", greenCli.status === 0, `退出码 ${greenCli.status}，stderr：${greenCli.stderr?.slice(-300)}`);
  const greenReport = existsSync(join(tmpdir(), "recheck-selftest-green.json"))
    ? JSON.parse(readFileSync(join(tmpdir(), "recheck-selftest-green.json"), "utf-8"))
    : null;
  ok("--json 报告 verdict=ok", greenReport?.verdict === "ok");

  async function writeGreenFixture() {
    const fixture = join(tmpdir(), `recheck-selftest-fixture-${Date.now()}.json`);
    workDirs.push(fixture);
    writeFileSync(fixture, JSON.stringify([{ source: "npm:pi-subagents@0.72.0", dir: "pi-subagents", display: "子代理" }]));
    return fixture;
  }

  console.log(failures === 0 ? "\n自测全过。" : `\n自测 ${failures} 项不过。`);
} catch (error) {
  failures += 1;
  console.error(`自测异常：${error?.stack || error}`);
} finally {
  for (const dir of workDirs) {
    try {
      safeRemoveSync(dir, { roots: [tmpdir()], origin: "recheck-builtin-pins.selftest 临时宿主/夹具", permanent: true });
    } catch {
      // Windows 句柄延迟：留给临时目录自清
    }
  }
}
process.exit(failures === 0 ? 0 : 1);

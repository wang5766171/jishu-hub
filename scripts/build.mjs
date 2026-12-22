import { spawnSync } from "node:child_process";
import { writeFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 随包扩展（src-tauri/resources/extensions/*.ts）先过一遍解析，放在所有构建步骤之前：
// 这些文件不在 tsc 的范围里，却会被部署进智能体目录、由每个引擎进程加载——解析不了就是所有引擎都起不来，
// 应用能开、会话发不出去。几秒钟就能拦下，不用等十分钟的构建白跑。
{
  console.log("Checking bundled extensions parse...");
  const check = spawnSync("node", ["./scripts/check-bundled-extensions.mjs"], { cwd: root, stdio: "inherit", shell: false });
  if (check.status !== 0) {
    console.error(`[build] check-bundled-extensions.mjs failed (exit ${check.status}) — aborting.`);
    process.exit(check.status ?? 1);
  }
}

// 1. Build third_party/pi (Native Node Agent)
const piRoot = resolve(root, "third_party", "pi");
const isNestedBuild = !!process.env.IS_BUILD_MJS;

if (existsSync(piRoot) && !isNestedBuild) {
  console.log("Building bundled pi agent via pack-pi.mjs...");
  const packResult = spawnSync("node", ["./scripts/pack-pi.mjs"], { cwd: root, stdio: "inherit", shell: false });
  // pi-bundle 构建失败必须终止整体打包（事故复盘：曾静默放行产出空
  // pi-bundle 的安装包，安装后 agent 缺 cli.js 报"未安装"）。
  if (packResult.status !== 0) {
    console.error(`[build] pack-pi.mjs failed (exit ${packResult.status}) — aborting.`);
    process.exit(packResult.status ?? 1);
  }
} else {
  console.log("Skipping bundled pi agent build (nested build).");
}

const steps = [
  ["node", ["./node_modules/typescript/bin/tsc", "-p", "tsconfig.app.json", "--noEmit", "--incremental", "false"]],
  ["node", ["./node_modules/typescript/bin/tsc", "-p", "tsconfig.node.json", "--noEmit", "--incremental", "false"]],
  ["node", ["./node_modules/vite/bin/vite.js", "build"]],
];

for (const [command, args] of steps) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: false,
  });

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

// 用户裁决：测试基建提交 git、但不进安装包——前端产物构建完先过守卫：
// e2e 测试基建（scripts/e2e、playwright）不得混进 dist / 打包清单 / 随包资源，命中即中止打包。
{
  console.log("Checking e2e test infra is not bundled...");
  const guard = spawnSync("node", ["./scripts/e2e/check-not-bundled.mjs"], { cwd: root, stdio: "inherit", shell: false });
  if (guard.status !== 0) {
    console.error(`[build] check-not-bundled.mjs failed (exit ${guard.status}) — aborting.`);
    process.exit(guard.status ?? 1);
  }
}

// v0.10.3 需求15：安装包带常用清单快照（前 300，首装没联网时市场兜底）——
// 打包时取当时的一份（Gitee → GitHub，两级都取不到 / 结构不对则终止打包：
// 宁可不打包也不出一份首开空市场的包；确认68）。
{
  console.log("Fetching registry list snapshot...");
  const snapshot = spawnSync("node", ["./scripts/fetch-registry-snapshot.mjs"], { cwd: root, stdio: "inherit", shell: false });
  if (snapshot.status !== 0) {
    console.error(`[build] fetch-registry-snapshot.mjs failed (exit ${snapshot.status}) — aborting.`);
    process.exit(snapshot.status ?? 1);
  }
}

// For macOS/Linux Tauri externalBin support, create a dummy file to satisfy tauri_build, then overwrite it
const rustInfo = spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout;
const targetTripleMatch = rustInfo.match(/host: (.+)/);
let sidecarTarget = null;
let sidecarName = null;

if (targetTripleMatch) {
  const targetTriple = targetTripleMatch[1].trim();
  sidecarName = process.platform === "win32" ? `jishu-cli-${targetTriple}.exe` : `jishu-cli-${targetTriple}`;
  sidecarTarget = resolve(root, "src-tauri", "target", "release", sidecarName);
  
  // Ensure directory exists and write a dummy file to satisfy build.rs externalBin check
  mkdirSync(resolve(root, "src-tauri", "target", "release"), { recursive: true });
  if (!existsSync(sidecarTarget)) {
    writeFileSync(sidecarTarget, "");
  }
}

// Build the CLI binary
const cliBuild = spawnSync("cargo", ["build", "--release", "--bin", "jishu-cli", "--features", "cli", "--manifest-path", "src-tauri/Cargo.toml"], {
  cwd: root,
  stdio: "inherit",
  shell: false,
});

if (cliBuild.status !== 0) {
  process.exit(cliBuild.status ?? 1);
}

const cliName = process.platform === "win32" ? "jishu-cli.exe" : "jishu-cli";
const cliSource = resolve(root, "src-tauri", "target", "release", cliName);
const nsisCliSource = resolve(root, "src-tauri", "nsis", "cli-source.nsh");

writeFileSync(nsisCliSource, `!define JISHU_CLI_SOURCE "${cliSource}"\n`);

if (sidecarTarget) {
  copyFileSync(cliSource, sidecarTarget);
  console.log(`Copied sidecar for externalBin: ${sidecarName}`);
}


// ---------------------------------------------------------
// 2. Run Tauri Build
// ---------------------------------------------------------
if (!process.env.IS_BUILD_MJS) {
  console.log("Running tauri build...");
  const tauriArgs = ["run", "tauri", "build"];

  const tauriBuild = spawnSync("npm", tauriArgs, {
    cwd: root,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, IS_BUILD_MJS: "1" }
  });

  if (tauriBuild.status !== 0) {
    process.exit(tauriBuild.status ?? 1);
  }

} else {
  console.log("Skipping nested tauri build...");
}


import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import { fileURLToPath } from "url";

const args = process.argv.slice(2);
const newVersion = args[0];

if (!newVersion) {
  console.error("Usage: node scripts/upgrade-version.mjs <new_version>");
  console.error("Example: node scripts/upgrade-version.mjs 0.78.1-2");
  process.exit(1);
}

const ROOT_DIR = path.resolve(process.cwd(), "third_party", "pi");
const PACKAGES_DIR = path.join(ROOT_DIR, "packages");

console.log(`🚀 Upgrading Jishu Agent to version: ${newVersion}\n`);

// 1. Create Git branch
console.log(`[1] Creating new git branch in third_party/pi...`);
try {
  execSync(`git checkout -b release_v${newVersion}`, { cwd: ROOT_DIR, stdio: "inherit" });
} catch (e) {
  console.log(`⚠️ Branch creation failed (maybe it already exists?), continuing...`);
}

// 2. Update package.jsons
console.log(`\n[2] Updating package.json versions...`);
const pkgsToUpdate = [
  "package.json",
  "packages/agent/package.json",
  "packages/ai/package.json",
  "packages/coding-agent/package.json",
  "packages/tui/package.json",
  // v0.85.0 起进入 coding-agent 运行时闭包的包（chord/telemetry）；
  // v1.1.0 起新增 codemode/mcp（运行时闭包）；durable/env 不入闭包不发布，
  // 但作为 workspace 包同样统一版本号。
  // （评审十二清理：packages/client、packages/protocol、packages/server
  // 目录仍在 fork，但上游已移除其 package.json（实测 2026-11-14），原条目
  // 被 existsSync 静默跳过——死条目删除。）
  "packages/chord/package.json",
  "packages/codemode/package.json",
  "packages/mcp/package.json",
  "packages/telemetry/package.json",
  "packages/evals/package.json",
  // v1.4.0-14 补：durable/env 同为 workspace 包统一版本号（其内部互相
  // 引用 pi-codemode/pi-durable 等，遗漏会导致 npm install 去 registry
  // 解析不存在的 @earendil-works 预发布版而 ETARGET）。
  "packages/durable/package.json",
  "packages/env/package.json",
  // v1.5.0-15 合并补：上游新增 packages/schema（@earendil-works/pi-schema，
  // 工具参数校验从 TypeBox 迁移），进入 agent/ai 运行时依赖——同上遗漏
  // 后果（ETARGET）。
  "packages/schema/package.json",
];

// workspace 内部包（@earendil-works/* 且在本仓库 packages/ 下有同名包）。
// 所有 workspace 成员对它们的引用都必须钉到 <Pi版本>-<自研尾号>：裸 Pi 版本
// （如 1.7.0）在 npm registry 上是真上游包，匹配不上 fork 版本时 npm 会悄悄
// 装外部副本（带 pi 品牌）嵌在该成员的 node_modules 下。
const internalDeps = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/chord",
  "@earendil-works/pi-telemetry",
  // v1.4.0-14 补：运行时闭包新增包与 workspace 互引（同上遗漏后果）。
  "@earendil-works/pi-codemode",
  "@earendil-works/pi-mcp",
  "@earendil-works/pi-durable",
  // v1.5.0-15 合并补：pi-schema（同上）。
  "@earendil-works/pi-schema",
  // v1.7.0-15 合并补：pi-env（durable/env 同为 workspace 包；apps/p2、p3 依赖它）。
  "@earendil-works/pi-env",
];

// fork packages/ 实际目录与清单一致性告警（console.warn 级，不阻断）：
// 仅比对「有 package.json 的 workspace 包」——目录存在但清单已被上游移除
// 的（如 client/protocol/server）本就不可能入 pkgsToUpdate，纳入比对只会
// 每次狼来了（修复轮回归收口：告警噪音与死条目删除结论自相矛盾）。
const actualPkgDirs = new Set(
  fs
    .readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(PACKAGES_DIR, d.name, "package.json")))
    .map((d) => d.name)
);
const listedPkgDirs = new Set(
  pkgsToUpdate
    .filter((p) => p.startsWith("packages/"))
    .map((p) => p.split("/")[1])
);
for (const name of actualPkgDirs) {
  if (!listedPkgDirs.has(name)) {
    console.warn(
      `⚠️ fork packages/${name} 不在 pkgsToUpdate 清单——若为新增 workspace 包（有 package.json）请补入，避免版本漂移 ETARGET`
    );
  }
}
for (const name of listedPkgDirs) {
  if (!actualPkgDirs.has(name)) {
    console.warn(
      `⚠️ packages/${name} 在 pkgsToUpdate 清单但 fork 目录已不存在——死条目，请清理 upgrade-version.mjs`
    );
  }
}

for (const pkgPath of pkgsToUpdate) {
  const fullPath = path.join(ROOT_DIR, pkgPath);
  if (fs.existsSync(fullPath)) {
    let json;
    try {
      json = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
    } catch (err) {
      throw new Error(`upgrade-version: 读取/解析 ${pkgPath} 失败——fork 包结构异常`, { cause: err });
    }
    const oldVersion = json.version;
    json.version = newVersion;

    // Also update cross-dependencies within the workspace
    // （评审十二同步：pi-server/pi-client/pi-protocol 已随上游移除，现存
    // workspace package.json 零引用（实测 grep 2026-11-14）——死条目删除。）
    for (const depType of ["dependencies", "devDependencies", "peerDependencies"]) {
      if (json[depType]) {
        for (const dep of Object.keys(json[depType])) {
          if (internalDeps.includes(dep)) {
            json[depType][dep] = newVersion;
          }
        }
      }
    }

    fs.writeFileSync(fullPath, JSON.stringify(json, null, "\t") + "\n");
    console.log(`  - Updated ${pkgPath} (from ${oldVersion} to ${newVersion})`);
  }
}

// v1.7.0-15 合并补：上游 v1.7.0 新增 apps/*（p2 / p3，private 实验性应用，workspace
// 成员）。它们对 pi 内部包写的是上游精确版本（如 1.7.0），与 fork 版本（1.7.0-15）
// 匹配不上——2026-12-03 合并实测 npm 从 registry 装了 15 个真上游包嵌在
// apps/*/node_modules 下。这里只钉内部依赖，不改它们自己的 version（上游原样）。
const APPS_DIR = path.join(ROOT_DIR, "apps");
if (fs.existsSync(APPS_DIR)) {
  for (const entry of fs.readdirSync(APPS_DIR, { withFileTypes: true })) {
    const pkgPath = path.join(APPS_DIR, entry.name, "package.json");
    if (!entry.isDirectory() || !fs.existsSync(pkgPath)) continue;
    const json = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    let changed = 0;
    for (const depType of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const deps = json[depType];
      if (!deps) continue;
      for (const dep of Object.keys(deps)) {
        if (internalDeps.includes(dep) && deps[dep] !== newVersion) {
          deps[dep] = newVersion;
          changed++;
        }
      }
    }
    if (changed > 0) {
      fs.writeFileSync(pkgPath, JSON.stringify(json, null, "\t") + "\n");
      console.log(`  - Pinned ${changed} internal deps in apps/${entry.name}/package.json (own version ${json.version} kept)`);
    }
  }
}

// 3. Update NPM Lockfile
console.log(`\n[3] Running npm install to sync the root package-lock.json...`);
try {
  execSync("npm install", { cwd: ROOT_DIR, stdio: "inherit" });
} catch {
  console.error("❌ npm install failed");
  process.exit(1);
}

// （v1.1.0 起：上游已移除 npm-shrinkwrap.json，coding-agent 只保留 install-lock，
// 原步骤 3.5 的 shrinkwrap 重生成随之取消。）

// 3.6 Regenerate coding-agent install-lock
console.log(`\n[3.6] Regenerating packages/coding-agent/install-lock...`);
try {
  execSync("npm run install-lock:coding-agent", { cwd: ROOT_DIR, stdio: "inherit" });
} catch {
  console.error("❌ Failed to regenerate coding-agent install-lock");
  process.exit(1);
}

// 4.5 Update Jishu Agent Version Constant
console.log(`\n[4.5] Updating Jishu Agent Version constant in Rust...`);
const modRsPath = path.resolve(process.cwd(), "src-tauri", "src", "agent", "jishu_self", "mod.rs");
if (fs.existsSync(modRsPath)) {
  let content = fs.readFileSync(modRsPath, "utf-8");
  const regex = /(\/\/\s*JISHU_AGENT_VERSION_START[\s\S]*?pub const PI_AGENT_VERSION:\s*&str\s*=\s*")[^"]+("\s*;[\s\S]*?\/\/\s*JISHU_AGENT_VERSION_END)/m;
  const match = content.match(regex);
  if (match) {
    content = content.replace(regex, `$1${newVersion}$2`);
    fs.writeFileSync(modRsPath, content);
    console.log(`  - Successfully updated src-tauri/src/agent/jishu_self/mod.rs`);
  } else {
    console.warn(`  ⚠️ Could not find PI_AGENT_VERSION marker in mod.rs. Please update it manually.`);
  }
}

// 5. Update only the current Pi maintenance branch references.
console.log(`\n[5] Updating current Pi branch references...`);
const piChangePath = path.resolve(process.cwd(), "PI_CHANGE.MD");
if (fs.existsSync(piChangePath)) {
  let content = fs.readFileSync(piChangePath, "utf-8");
  content = content.replace(
    /(\| 当前维护分支 \| `)release_v[^`]+(` \|)/,
    `$1release_v${newVersion}$2`,
  );
  content = content.replace(
    /(\| `\.gitmodules` branch \| `)release_v[^`]+(` \|)/,
    `$1release_v${newVersion}$2`,
  );
  fs.writeFileSync(piChangePath, content);
  console.log(`  - Updated current branch fields in PI_CHANGE.MD`);
}

const gitmodulesPath = path.resolve(process.cwd(), ".gitmodules");
if (fs.existsSync(gitmodulesPath)) {
  let content = fs.readFileSync(gitmodulesPath, "utf-8");
  content = content.replace(
    /(submodule "third_party\/pi"\][\s\S]*?\bbranch\s*=\s*)[^\r\n]+/,
    `$1release_v${newVersion}`,
  );
  fs.writeFileSync(gitmodulesPath, content);
  console.log(`  - Updated .gitmodules branch`);
}

console.log(`\n✅ Upgrade Complete!`);
console.log(`=============================================`);
console.log(`Next Steps:`);
console.log(`1. Review the changes in git (both jishu-hub and third_party/pi)`);
console.log(`2. Commit the changes in third_party/pi:`);
console.log(`   cd third_party/pi`);
console.log(`   git commit -am "chore: bump version to ${newVersion}"`);
console.log(`   git push -u origin release_v${newVersion}`);
console.log(`3. Commit the changes in jishu-hub:`);
console.log(`   cd ../..`);
console.log(`   git commit -am "chore: upgrade jishu-agent binding to ${newVersion}"`);
console.log(`=============================================\n`);

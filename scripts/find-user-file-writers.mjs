#!/usr/bin/env node
/**
 * find-user-file-writers.mjs —— 找出是哪几条 Rust 库测试在动用户真实的配置文件。
 *
 * 背景（2026-12-08）：变异检查把校验故意拿掉之后，一条没隔离的测试把不合法的保温模式写进了真实的
 * settings.json；随后又发现全量 `cargo test --lib` 每跑一遍都会原样重写两份 mcp.json。两种都不是看输出能发现的。
 *
 * 做法：先把库测试编好，再**单线程**跑一遍（libtest 单线程按名字顺序执行，所以「跑到第几条」对得上号），
 * 每 30 毫秒比一次 scripts/lib/user-files.mjs 里那几份文件的指纹（修改时间 + 内容）；变了就记下这时在跑哪一条。
 *
 * 用法（仓库根目录；开发实例要先停掉）：
 *   node scripts/find-user-file-writers.mjs            # 先 cargo test --lib --no-run，再跑
 *   node scripts/find-user-file-writers.mjs --no-build # 已经编好了，直接跑
 *
 * 退出码：0 = 一条都没动；1 = 有用例动了用户的文件（逐条列出来）；2 = 用法不对 / 编不过 / 找不到测试可执行文件。
 * 它只读那几份文件（只取修改时间和摘要，不打印内容）；测试本身动了什么，是测试的事——所以跑之前先确认
 * 那几份文件现在是好的，动过了的话这个工具不会帮你恢复。
 */
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snapshotUserFiles, touchedUserFiles, describeTouched, USER_FILES } from "./lib/user-files.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAURI = path.join(ROOT, "src-tauri");
const args = process.argv.slice(2);
if (args.some((a) => a !== "--no-build")) {
  console.error("用法：node scripts/find-user-file-writers.mjs [--no-build]");
  process.exit(2);
}

if (!args.includes("--no-build")) {
  const build = spawnSync("cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml", "--lib", "--no-run"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (build.status !== 0) {
    console.error(`库测试编不过（退出码 ${build.status}）——先把它修好`);
    process.exit(2);
  }
}
const deps = path.join(TAURI, "target", "debug", "deps");
const newest = fs
  .readdirSync(deps)
  .filter((name) => /^app_lib-[0-9a-f]+\.exe$/.test(name))
  .map((name) => ({ name, at: fs.statSync(path.join(deps, name)).mtimeMs }))
  .sort((a, b) => b.at - a.at)[0];
if (!newest) {
  console.error(`找不到库测试的可执行文件（${deps} 下没有 app_lib-*.exe）`);
  process.exit(2);
}
const exe = path.join(deps, newest.name);

const listed = spawnSync(exe, ["--list"], { cwd: TAURI, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const names = listed.stdout
  .split("\n")
  .filter((line) => line.endsWith(": test"))
  .map((line) => line.slice(0, -": test".length).trim());
console.log(`盯着的文件：${USER_FILES.map(([label]) => label).join("、")}`);
console.log(`用例 ${names.length} 条，单线程跑（${newest.name}）`);

let before = snapshotUserFiles();
const hits = [];
let done = 0;
const startedAt = Date.now();
const child = spawn(exe, ["--test-threads=1"], { cwd: TAURI, stdio: ["ignore", "pipe", "pipe"] });
let pending = "";
const onOut = (chunk) => {
  pending += chunk.toString();
  let at;
  while ((at = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, at).trim();
    pending = pending.slice(at + 1);
    if (/^test \S+ \.\.\. /.test(line)) done += 1;
  }
};
child.stdout.on("data", onOut);
child.stderr.on("data", onOut);
const timer = setInterval(() => {
  const touched = touchedUserFiles(before);
  if (!touched.length) return;
  // 正在跑的是下一条（跑完才会打印一行）；单线程按名字顺序，所以对得上
  const running = names[done] ?? "<最后一条之后的收尾>";
  hits.push({ test: running, files: touched.map((t) => t.label), changed: touched.some((t) => t.contentChanged) });
  console.log(
    `！！ ${new Date().toLocaleTimeString("zh-CN", { hour12: false })} 动了 ${describeTouched(touched)} —— 正在跑：${running}`,
  );
  before = snapshotUserFiles();
}, 30);
child.on("exit", (code) => {
  clearInterval(timer);
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  if (!hits.length) {
    console.log(`跑完 ${done} 条（${seconds} 秒，退出码 ${code}）：没有一条动过用户的文件`);
    process.exit(0);
  }
  console.log(`跑完 ${done} 条（${seconds} 秒）：有 ${hits.length} 处动了用户的文件——`);
  for (const hit of hits) console.log(`   ${hit.test}  →  ${hit.files.join("、")}${hit.changed ? "（内容变了）" : "（内容没变）"}`);
  process.exit(1);
});

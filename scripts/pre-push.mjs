#!/usr/bin/env node
/**
 * pre-push：推送之前跑的检查（原生钩子 `.git/hooks/pre-push` 调起它；`node scripts/pre-push.mjs` 可以手动跑）。
 *
 * 检查项随「文件体系改造」的批次逐步接入，每一项只在该批就绪之后才加：
 *   批次 0   工作区干净；按改动范围跑现有验证门（前端：类型检查、单元测试，触到没有测试覆盖的大文件时加生产构建；
 *            Rust：格式、编译检查、测试）；`npm run lint` 按退出码
 *   批次 1   `scripts/check-doc-refs.mjs`：仓库内不引用仓库外路径、不引用不存在的文件（规则和假阳性登记见那个文件的头）
 *   批次 2   同一个脚本多查知识库：README 的「对应代码版本」要和 `package.json` 一致、不记行号、锚点表里的文件和符号要还在
 *   批次 4   `scripts/check-stale-doc-phrases.mjs`：作废说法登记表里的旧说法，不得再出现在文档或代码注释里
 *            （同一个脚本还守着「代码注释不引用文档章节」「不引用仓库外的需求文档」）
 *   批次 5   `npm run guard`（`scripts/guard/run.mjs`）：守卫测试 + 扫描检查，只拦新违规，存量记在基线里
 *
 * 改动范围怎么定：钩子从标准输入拿到「本地引用、本地提交、远端引用、远端提交、远端地址」。远端已经有这个分支时，
 * 范围 = 远端提交到本地提交之间改动的文件；远端还没有这个分支（第一次推）时，取本地提交与这个远端已有分支里
 * 最近的一个的合并基点；这个远端一个分支都还没有时，退到 `origin` 的默认分支；连 `origin` 也没有，就从空树比起。
 * 环境变量 `JISHU_PREPUSH_BASE` 可以直接指定基点（手动跑、或拿本地裸仓库试钩子的时候用）。
 *
 * 用法（仓库根目录）：
 *   node scripts/pre-push.mjs                        手动跑一遍：基点取 JISHU_PREPUSH_BASE，没设就取当前分支的上游
 *   JISHU_PREPUSH_BASE=<提交号> node scripts/pre-push.mjs
 *
 * 退出码：0 全部通过；1 有检查没过（推送被拦）；2 钩子自己出了错（看清是什么错，不要直接绕过）。
 * 确实要跳过：`git push --no-verify`——跳过了什么、为什么，写进提交说明或汇报里。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[pre-push]";
const ZERO_SHA = /^0+$/;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** 跑 `cargo test` 会被改写的用户配置（库测试里有用例会动真实的配置文件）：跑之前记指纹，跑完被改写的原样写回。 */
const USER_FILES = [
  ["引擎设置 settings.json", path.join(os.homedir(), ".jishu-agent", "agent", "settings.json")],
  ["MCP 配置 ~/.config/mcp/mcp.json", path.join(os.homedir(), ".config", "mcp", "mcp.json")],
  ["MCP 配置 ~/.jishu-agent/agent/mcp.json", path.join(os.homedir(), ".jishu-agent", "agent", "mcp.json")],
  ["模型设置 models.json", path.join(os.homedir(), ".jishu-agent", "agent", "models.json")],
];

const log = (msg = "") => console.log(`${TAG} ${msg}`);

function git(args, { allowFail = false } = {}) {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(" ")} 失败（${r.status}）：${String(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r;
}
const gitText = (args, opts) => String(git(args, opts).stdout).trim();
const refLines = (text) =>
  text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

/** 读钩子的标准输入：一行一条 `<本地引用> <本地提交> <远端引用> <远端提交> [<地址>]`。手动跑（标准输入是终端）返回空。 */
async function readRefUpdates() {
  if (process.stdin.isTTY) return [];
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks)
    .toString("utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [localRef, localSha, remoteRef, remoteSha, url = ""] = l.split(/\s+/);
      return { localRef, localSha, remoteRef, remoteSha, url };
    });
}

const normUrl = (u) => String(u || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** 推送地址对应哪个远端名（本地裸仓库当远端时写法可能只差前缀，所以只比最后两段）。 */
function remoteNameFor(url) {
  if (!url) return null;
  const tail = normUrl(url).split("/").slice(-2).join("/");
  for (const name of refLines(gitText(["remote"]))) {
    for (const args of [["remote", "get-url", name], ["remote", "get-url", "--push", name]]) {
      const u = normUrl(gitText(args, { allowFail: true }));
      if (u && (u === normUrl(url) || u.endsWith(tail))) return name;
    }
  }
  return null;
}

/** 远端还没有这个分支：基点取这个远端已有分支里最近的一个；都没有就退到 origin 的默认分支；再没有就从空树比起。 */
function baseForNewBranch(localSha, url) {
  if (process.env.JISHU_PREPUSH_BASE) return process.env.JISHU_PREPUSH_BASE.trim();
  const remote = remoteNameFor(url) || "origin";
  const candidates = refLines(gitText(["for-each-ref", "--format=%(refname)", `refs/remotes/${remote}/`], { allowFail: true }));
  if (remote !== "origin") candidates.push(...refLines(gitText(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"], { allowFail: true })));
  let best = null;
  for (const ref of candidates) {
    const mb = gitText(["merge-base", ref, localSha], { allowFail: true });
    if (!mb) continue;
    const ahead = Number(gitText(["rev-list", "--count", `${mb}..${localSha}`]));
    if (!best || ahead < best.ahead) best = { mb, ahead };
  }
  return best ? best.mb : EMPTY_TREE;
}

function changedFiles(updates) {
  const all = new Set();
  for (const u of updates) {
    const base = ZERO_SHA.test(u.remoteSha) ? baseForNewBranch(u.localSha, u.url) : u.remoteSha;
    log(`  ${u.localRef} → ${u.remoteRef}：基点 ${base.slice(0, 10)}`);
    for (const f of git(["diff", "--name-only", "--no-renames", "-z", base, u.localSha]).stdout.split("\0")) if (f.trim()) all.add(f.trim());
  }
  return [...all].sort((a, b) => a.localeCompare(b));
}

/** 跑一条命令，输出原样透出，返回退出码；起不来返回 -1。 */
function run(cmd, args) {
  return new Promise((resolve) => {
    log(`$ ${cmd} ${args.join(" ")}`);
    const child = spawn(cmd, args, { cwd: ROOT, stdio: "inherit", windowsHide: true });
    child.on("error", (e) => {
      log(`起不来：${e.message}`);
      resolve(-1);
    });
    child.on("exit", (code) => resolve(code ?? -1));
  });
}
const node = (script, ...args) => run(process.execPath, [script, ...args]);
/** npm 在 Windows 上是个 .cmd，不经命令解释器起不来；参数只有脚本名，不涉及引号。 */
function npm(script) {
  return new Promise((resolve) => {
    log(`$ npm run ${script}`);
    const child = spawn("npm", ["run", script], { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" });
    child.on("error", (e) => {
      log(`起不来：${e.message}`);
      resolve(-1);
    });
    child.on("exit", (code) => resolve(code ?? -1));
  });
}

const digestOf = (file) => {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
};

/** `cargo test` 前后比对用户配置：被测试改写的原样写回（快照放临时目录，用完即删），并大声报出来。 */
async function cargoTestWithGuard(args) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jishu-prepush-cfg-"));
  const before = USER_FILES.map(([label, file]) => {
    const digest = digestOf(file);
    if (digest !== null) copyFileSync(file, path.join(dir, String(USER_FILES.findIndex(([, f]) => f === file))));
    return { label, file, digest };
  });
  const code = await run("cargo", args);
  let rewritten = 0;
  before.forEach((entry, i) => {
    if (entry.digest === null || digestOf(entry.file) === entry.digest) return;
    const backup = path.join(dir, String(i));
    if (existsSync(backup)) writeFileSync(entry.file, readFileSync(backup));
    rewritten += 1;
    log(`⚠ 有测试改写了用户目录里的${entry.label}，已按跑之前的内容写回（现在${digestOf(entry.file) === entry.digest ? "一致" : "仍然不一致，要人来看"}）。这是测试隔离的欠账：会写用户目录的测试必须换成临时目录。`);
  });
  rmSync(dir, { recursive: true, force: true });
  if (rewritten) log(`⚠ 这一轮有 ${rewritten} 份用户配置被测试改写过（已还原）。`);
  return code;
}

/** 改到的前端文件里有没有「无测试覆盖的大文件」（触及时要补 `vite build`）：≥1000 行、同目录没有同名测试、也没有测试引用它。 */
function untestedLargeFile(files) {
  for (const f of files) {
    if (!f.startsWith("src/") || /\.test\.[tj]sx?$/.test(f) || /\.d\.ts$/.test(f)) continue;
    const full = path.join(ROOT, f);
    let text;
    try {
      text = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (text.split("\n").length < 1000) continue;
    const dir = path.dirname(full);
    const base = path.basename(f).replace(/\.[^.]+$/, "");
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    const tests = names.filter((n) => /\.test\.[tj]sx?$/.test(n));
    if (tests.some((n) => n.startsWith(`${base}.test.`))) continue;
    if (tests.some((n) => readFileSync(path.join(dir, n), "utf8").includes(base))) continue;
    return f;
  }
  return null;
}

async function main() {
  const updates = (await readRefUpdates()).filter((u) => !ZERO_SHA.test(u.localSha));
  const manual = updates.length === 0;
  const live = manual ? [{ localRef: "HEAD", localSha: gitText(["rev-parse", "HEAD"]), remoteRef: "(手动运行)", remoteSha: "0".repeat(40), url: "" }] : updates;
  const failed = [];
  log(manual ? "手动运行（不是推送触发的）" : `要推送 ${live.length} 个分支更新`);

  const step = async (name, fn) => {
    log("");
    log(`== ${name}`);
    const t0 = Date.now();
    try {
      const ok = await fn();
      const secs = Math.round((Date.now() - t0) / 1000);
      if (ok === false) {
        failed.push(name);
        log(`没过（${secs} 秒）`);
      } else log(`过（${secs} 秒）`);
    } catch (e) {
      failed.push(name);
      log(`没过：${String(e?.message || e).slice(0, 2000)}`);
    }
  };

  await step("工作区干净", () => {
    const lines = gitText(["status", "--porcelain"]).split("\n").filter(Boolean);
    if (!lines.length) return true;
    log("工作区里还有没提交的内容（推上去的和磁盘上的不一致）：");
    for (const l of lines.slice(0, 30)) log(`  ${l}`);
    if (lines.length > 30) log(`  …还有 ${lines.length - 30} 行`);
    return false;
  });

  let files = [];
  await step("改动范围", () => {
    if (manual && !process.env.JISHU_PREPUSH_BASE) {
      const upstream = gitText(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { allowFail: true });
      if (!upstream || upstream === "@" || upstream.includes("@{")) {
        log("手动运行要指定基点：JISHU_PREPUSH_BASE=<提交号>（当前分支没有上游可比）");
        return false;
      }
      process.env.JISHU_PREPUSH_BASE = gitText(["rev-parse", upstream]);
    }
    files = changedFiles(live);
    log(`改动的文件 ${files.length} 个`);
    for (const f of files.slice(0, 40)) log(`  ${f}`);
    if (files.length > 40) log(`  …还有 ${files.length - 40} 个`);
    return true;
  });

  // 只改文档（Markdown）不触发重的验证门：它不进编译产物
  const code = (f) => !f.endsWith(".md");
  const frontend = files.some((f) => code(f) && (f.startsWith("src/") || /^tsconfig[^/]*\.json$/.test(f)));
  const rust = files.some((f) => code(f) && f.startsWith("src-tauri/") && !f.startsWith("src-tauri/gen/"));

  if (frontend) {
    await step("前端类型检查（npx tsc -b）", async () => (await node("node_modules/typescript/bin/tsc", "-b")) === 0);
    await step("前端测试（npx vitest run）", async () => (await node("node_modules/vitest/vitest.mjs", "run")) === 0);
    const big = untestedLargeFile(files);
    if (big) await step(`生产构建（npx vite build）——改到了没有测试覆盖的大文件 ${big}`, async () => (await node("node_modules/vite/bin/vite.js", "build")) === 0);
  } else log("\n（没改前端代码，跳过类型检查与前端测试）");
  if (rust) {
    const manifest = ["--manifest-path", "src-tauri/Cargo.toml"];
    await step("Rust 格式（cargo fmt --check）", async () => (await run("cargo", ["fmt", ...manifest, "--", "--check"])) === 0);
    await step("Rust 编译检查（cargo check）", async () => (await run("cargo", ["check", ...manifest])) === 0);
    await step("Rust 测试（cargo test）", async () => (await cargoTestWithGuard(["test", ...manifest])) === 0);
  } else log("\n（没改 Rust 代码，跳过格式、编译检查与测试）");
  await step("静态检查（npm run lint，按退出码）", async () => (await npm("lint")) === 0);
  await step("文档引用（scripts/check-doc-refs.mjs）", async () => (await node("scripts/check-doc-refs.mjs")) === 0);
  await step("作废说法（scripts/check-stale-doc-phrases.mjs）", async () => (await node("scripts/check-stale-doc-phrases.mjs")) === 0);
  await step("守卫（npm run guard：守卫测试 + 扫描检查，只拦新违规）", async () => (await node("scripts/guard/run.mjs")) === 0);

  log("");
  if (failed.length) {
    log(`推送被拦：${failed.length} 项没过——${failed.join("、")}`);
    return 1;
  }
  log("全部通过");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`${TAG} 钩子自己出了错：${e?.stack || e}`);
    process.exit(2);
  },
);

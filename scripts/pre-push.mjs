#!/usr/bin/env node
/**
 * pre-push：**推 master 的时候**跑的检查（原生钩子 `.git/hooks/pre-push` 调起它；手动跑要带 `--manual`）。
 *
 * 只有推 master 才是发版，所以只拦它；推别的分支、推标签都是过程里的临时动作，不拦、直接放行。
 *
 * 检查项：
 *   工作区干净
 *   按改动范围跑现有验证门（前端：类型检查、单元测试，触到没有测试覆盖的大文件时加生产构建；
 *            Rust：格式、编译检查、测试）；`npm run lint` 按退出码
 *   `scripts/check-doc-refs.mjs`：仓库内不引用仓库外路径、不引用不存在的文件、章节引用对得上、知识库的版本 / 行号 / 锚点表
 *            （规则和假阳性登记见那个文件的头）
 *   `scripts/check-stale-doc-phrases.mjs`：作废说法登记表里的旧说法，不得再出现在文档或代码注释里
 *            （同一个脚本还守着「代码注释不引用文档章节」「不引用仓库外的需求文档」）
 *   `npm run guard`（`scripts/guard/run.mjs`）：守卫测试 + 扫描检查，只拦新违规，存量记在基线里
 *
 * 改动范围怎么定：**和上一个版本标签比**（`vX.Y.Z` 这种标签里版本最高的那个，且是这次要推的提交的祖先）——
 * 从那个标签到这次要推的提交之间改动的文件，就是这一版要发出去的内容。一个版本标签都没有时，从空树比起。
 * 发版后又在原版本分支上修了东西重发的，也是这么比：比出来的就是打完标签之后的那些修复。
 *
 * 用法（仓库根目录）：
 *   node scripts/pre-push.mjs --manual    手动按发版的口径跑一遍（把当前的 HEAD 当作要推到 master 的提交，基点是上一个版本标签）
 *
 * 不带 `--manual` 时只认 git 传进来的推送信息：这次没有推 master 就直接放行。
 * 手动跑必须显式说，不能拿「没读到推送信息」当手动运行——git 调起钩子时标准输入是一根管道，
 * 推一个已经是最新的分支时它照样调起钩子、却什么都不传，读到的是空的。
 *
 * 退出码：0 全部通过（或者推的不是 master）；1 有检查没过（推送被拦）；2 钩子自己出了错（看清是什么错，不要直接绕过）。
 * 确实要跳过：`git push --no-verify`——跳过了什么、为什么，写进提交说明或汇报里。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeRemoveSync } from "./lib/safe-delete.mjs";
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

const cmpVersion = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];

/** 上一个版本标签：`vX.Y.Z` 这种标签里版本最高、并且是 `sha` 祖先的那一个。一个都没有返回 null。 */
function previousTag(sha) {
  const tags = refLines(gitText(["for-each-ref", "--merged", sha, "--format=%(refname:short)", "refs/tags/"], { allowFail: true }))
    .map((name) => ({ name, m: /^v(\d+)\.(\d+)\.(\d+)$/.exec(name) }))
    .filter((t) => t.m)
    .map((t) => ({ name: t.name, v: t.m.slice(1).map(Number) }));
  if (!tags.length) return null;
  tags.sort((x, y) => cmpVersion(y.v, x.v));
  return tags[0].name;
}

/** 从基点到要推的提交之间改动的文件。 */
function changedFiles(base, sha) {
  const out = git(["diff", "--name-only", "--no-renames", "-z", base, sha]).stdout
    .split("\0")
    .map((f) => f.trim())
    .filter(Boolean);
  return [...new Set(out)].sort((x, y) => x.localeCompare(y));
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
  safeRemoveSync(dir, { roots: [path.dirname(dir)], origin: "pre-push 用户配置备份清理", permanent: true });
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
  const manual = process.argv.includes("--manual");
  const updates = manual ? [] : await readRefUpdates();
  // 只拦推 master。推别的分支、推标签都是过程里的临时动作，直接放行
  const master = updates.find((u) => u.remoteRef === "refs/heads/master" && !ZERO_SHA.test(u.localSha));
  if (!manual && !master) {
    const what = updates.length ? updates.map((u) => u.remoteRef).join("、") : "没有要更新的分支";
    log(`这次推送里没有 master（${what}）：不检查，直接放行——只有推 master 才是发版`);
    return 0;
  }
  const sha = master ? master.localSha : gitText(["rev-parse", "HEAD"]);
  const failed = [];
  log(manual ? "手动运行（不是推送触发的）：按「把当前的 HEAD 推到 master」算" : `要把 ${master.localRef} 推到 master（${sha.slice(0, 10)}）`);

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
  await step("改动范围（和上一个版本标签比）", () => {
    const tag = previousTag(sha);
    const base = tag ?? EMPTY_TREE;
    const baseCommit = tag ? gitText(["rev-parse", "--short=10", `${tag}^{commit}`]) : EMPTY_TREE.slice(0, 10);
    log(`  基点：${tag ? `上一个版本标签 ${tag}（提交 ${baseCommit}）` : `空树（还没有版本标签，${baseCommit}）`}`);
    files = changedFiles(base, sha);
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

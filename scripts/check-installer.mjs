#!/usr/bin/env node
/**
 * 安装包核对（`npm run build` 跑完之后、交付之前做一遍）。
 *
 * 从前这七项每次都是手敲一串命令，漏一项不会有人提醒。这里收成一个脚本，任何一项不过就退出码 1：
 *   1. 安装包在：路径、大小、时间
 *   2. 版本号：安装包和 target/release/jishu-hub.exe 里写的 FileVersion / ProductVersion 等于这一版的版本号
 *   3. 新鲜度：没有任何产品源码比产物新（前端源码对 dist/assets/*.js，Rust 源码和运行时包对主程序）
 *   4. 产物里有这一版的东西：`--must-contain` 是前端文字，去 dist/assets/*.js 里找；
 *      `--exe-must-contain` / `--exe-must-not-contain` 是命令名、版本号这类，按字节在主程序里找
 *   5. 构建日志：打包守卫自测通过、运行时包冒烟通过、exit=0；并把日志里所有 warning 行列出来给人看
 *   6. 安装包的 SHA-256
 *   7. 运行时包：仓库里那份和进包那份逐字节一致，解压冒烟再跑一遍
 *
 * 它只读文件，不改任何东西，也不启动应用（不安装、不碰已安装的版本）。用法：
 *   node scripts/check-installer.mjs [--version x.y.z] [--build-log <路径>] [--json <输出路径>]
 *     [--must-contain <文字>]... [--exe-must-contain <文字>]... [--exe-must-not-contain <文字>]...
 *     [--skip-zip-verify]
 * 版本号不传就用 src-tauri/tauri.conf.json 里的（和 Cargo.toml 对不上先报出来）。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const NSIS_DIR = join(root, "src-tauri", "target", "release", "bundle", "nsis");
const MAIN_EXE = join(root, "src-tauri", "target", "release", "jishu-hub.exe");
const RUNTIME_ZIP = join(root, "third_party", "pi-runtime.zip");
/** 进包的那份：Tauri 按资源在仓库里的相对位置摆到 target/release 下，上一级目录记成 `_up_`。 */
const BUNDLED_ZIP = join(root, "src-tauri", "target", "release", "_up_", "third_party", "pi-runtime.zip");

function parseArgs(argv) {
  const opt = { mustContain: [], exeMustContain: [], exeMustNotContain: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) {
        console.error(`${arg} 后面少一个值`);
        process.exit(2);
      }
      return argv[++i];
    };
    if (arg === "--version") opt.version = value();
    else if (arg === "--build-log") opt.buildLog = resolve(value());
    else if (arg === "--json") opt.json = resolve(value());
    else if (arg === "--must-contain") opt.mustContain.push(value());
    else if (arg === "--exe-must-contain") opt.exeMustContain.push(value());
    else if (arg === "--exe-must-not-contain") opt.exeMustNotContain.push(value());
    else if (arg === "--skip-zip-verify") opt.skipZipVerify = true;
    else {
      console.error(`不认识的参数：${arg}`);
      process.exit(2);
    }
  }
  return opt;
}

const results = [];
/** pass：true 过、false 不过、null 这一项前提不成立、如实跳过。 */
function record(id, title, pass, note = "") {
  results.push({ id, title, pass, note });
  console.log(`${pass === null ? "跳过" : pass ? "过  " : "不过"}  ${id} ${title}${note ? ` —— ${note}` : ""}`);
}

const pad = (n) => String(n).padStart(2, "0");
/** 本机时区的「年-月-日 时:分:秒.毫秒」，不改时区。 */
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
/** 版本资源里 0.10.1 可能写成 0.10.1.0（第四段是修订号），只认前三段。 */
const versionOf = (text) => (text ?? "").trim().replace(/\.0$/, "");

/** 文字在前端包里可能原样出现，也可能被转成 \uXXXX；两种写法都算找到。 */
function frontNeedleRegExp(text) {
  const body = [...text]
    .map((ch) => {
      const unit = ch.charCodeAt(0);
      // 代理对（emoji 这类）在包里是写成两个 \u 的
      const escaped = [...ch].map((part) => `\\\\u${part.charCodeAt(0).toString(16)}`).join("");
      return unit > 127 ? `(?:${ch}|${escaped})` : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(body, "gi");
}

function countOccurrences(buf, text) {
  const needle = Buffer.from(text, "utf8");
  let count = 0;
  for (let at = buf.indexOf(needle); at !== -1; at = buf.indexOf(needle, at + needle.length)) count++;
  return count;
}

function peVersionInfo(file) {
  if (process.platform !== "win32") return null;
  const script =
    `$v = (Get-Item -LiteralPath '${file.replace(/'/g, "''")}').VersionInfo; ` +
    "@{FileVersion=$v.FileVersion; ProductVersion=$v.ProductVersion} | ConvertTo-Json -Compress";
  const run = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  if (run.status !== 0) throw new Error((run.stderr || run.stdout || "").trim().slice(0, 200));
  return JSON.parse(run.stdout.trim());
}

function trackedFiles() {
  const run = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error((run.stderr || "").trim().slice(0, 200));
  return run.stdout.split("\0").filter(Boolean);
}

const FRONT_SOURCE = (file) => /^(src|public)\//.test(file) || /^(index\.html|package(-lock)?\.json|vite\.config\.|tsconfig|tailwind\.config\.|postcss\.config\.)/.test(file);
const RUST_SOURCE = (file) => file.startsWith("src-tauri/");

/** 比产品源码和产物的时间，返回比产物新的文件（最多列几个名字）。 */
function newerThan(files, artifactMs) {
  const newer = [];
  let newest = null;
  for (const file of files) {
    let mtime;
    try {
      mtime = statSync(join(root, file)).mtimeMs;
    } catch {
      continue; // 刚删掉还没提交的文件
    }
    if (newest === null || mtime > newest.mtime) newest = { file, mtime };
    if (mtime > artifactMs) newer.push(file);
  }
  return { newer, newest };
}

const opt = parseArgs(process.argv.slice(2));
let failure = null;
let checkedVersion = opt.version ?? null;

try {
  const tauriVersion = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")).version;
  const cargoVersion = readFileSync(join(root, "src-tauri", "Cargo.toml"), "utf8").match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  const version = opt.version ?? tauriVersion;
  checkedVersion = version;
  record(
    "0",
    "版本号一处认定",
    version === tauriVersion && version === cargoVersion,
    `tauri.conf.json ${tauriVersion}、Cargo.toml ${cargoVersion}、按 ${version} 核对`,
  );

  // 1. 安装包在
  const candidates = existsSync(NSIS_DIR)
    ? readdirSync(NSIS_DIR).filter((name) => name.startsWith(`Jishu Hub_${version}_`) && name.endsWith("-setup.exe"))
    : [];
  const installerName = candidates.find((name) => name.includes("x64")) ?? candidates[0];
  const installer = installerName ? join(NSIS_DIR, installerName) : null;
  let installerBuf = null;
  if (!installer) {
    record("1", "安装包在", false, `${NSIS_DIR} 下没有 Jishu Hub_${version}_*-setup.exe`);
  } else {
    const st = statSync(installer);
    installerBuf = readFileSync(installer);
    record("1", "安装包在", true, `${installerName}，${st.size} 字节（${mb(st.size)}），${stamp(st.mtimeMs)}`);
  }

  // 2. 版本号
  if (!installer) {
    record("2", "安装包和主程序里写的版本号", null, "没有安装包");
  } else {
    const main = existsSync(MAIN_EXE) ? peVersionInfo(MAIN_EXE) : null;
    const setup = peVersionInfo(installer);
    const values = [setup?.FileVersion, setup?.ProductVersion, main?.FileVersion, main?.ProductVersion];
    record(
      "2",
      "安装包和主程序里写的版本号",
      values.every((text) => versionOf(text) === version),
      `安装包 ${setup?.FileVersion} / ${setup?.ProductVersion}；主程序 ${main?.FileVersion ?? "没有"} / ${main?.ProductVersion ?? "没有"}`,
    );
  }

  // 3. 新鲜度
  const tracked = trackedFiles();
  const jsFiles = existsSync(join(root, "dist", "assets"))
    ? readdirSync(join(root, "dist", "assets")).filter((name) => name.endsWith(".js"))
    : [];
  const front = newerThan(tracked.filter(FRONT_SOURCE), jsFiles.length ? Math.max(...jsFiles.map((name) => statSync(join(root, "dist", "assets", name)).mtimeMs)) : 0);
  record(
    "3a",
    "没有前端源码比 dist/assets/*.js 新",
    jsFiles.length > 0 && front.newer.length === 0,
    jsFiles.length === 0
      ? "dist/assets 下没有 js"
      : front.newer.length === 0
        ? `最新的前端源码 ${front.newest?.file}（${stamp(front.newest?.mtime ?? 0)}）`
        : `比产物新 ${front.newer.length} 个：${front.newer.slice(0, 5).join("、")}`,
  );
  const rustInputs = [...tracked.filter(RUST_SOURCE), ...(existsSync(RUNTIME_ZIP) ? ["third_party/pi-runtime.zip"] : [])];
  const exeMs = existsSync(MAIN_EXE) ? statSync(MAIN_EXE).mtimeMs : 0;
  const rust = newerThan(rustInputs, exeMs);
  record(
    "3b",
    "没有 Rust 源码和运行时包比主程序新",
    exeMs > 0 && rust.newer.length === 0,
    exeMs === 0
      ? "没有 target/release/jishu-hub.exe"
      : rust.newer.length === 0
        ? `最新的 ${rust.newest?.file}（${stamp(rust.newest?.mtime ?? 0)}），主程序 ${stamp(exeMs)}`
        : `比主程序新 ${rust.newer.length} 个：${rust.newer.slice(0, 5).join("、")}`,
  );

  // 4. 产物里有这一版的东西
  const frontBundle = jsFiles.map((name) => readFileSync(join(root, "dist", "assets", name), "utf8")).join("\n");
  for (const text of opt.mustContain) {
    const hits = (frontBundle.match(frontNeedleRegExp(text)) ?? []).length;
    record("4", `前端包里有「${text}」`, hits > 0, hits ? `${hits} 处` : "dist/assets/*.js 里没找到");
  }
  if (opt.exeMustContain.length || opt.exeMustNotContain.length) {
    const exeBuf = existsSync(MAIN_EXE) ? readFileSync(MAIN_EXE) : null;
    for (const text of opt.exeMustContain) {
      const hits = exeBuf ? countOccurrences(exeBuf, text) : 0;
      record("4", `主程序里有「${text}」`, hits > 0, hits ? `${hits} 处` : "没找到");
    }
    for (const text of opt.exeMustNotContain) {
      const hits = exeBuf ? countOccurrences(exeBuf, text) : 0;
      record("4", `主程序里没有「${text}」`, exeBuf !== null && hits === 0, hits ? `还有 ${hits} 处` : "0 处");
    }
  }

  // 5. 构建日志
  if (!opt.buildLog) {
    record("5", "构建日志（没给 --build-log）", null, "");
  } else {
    const log = readFileSync(opt.buildLog, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
    const lines = log.split(/\r?\n/);
    const exitCode = lines.filter((line) => line.trim()).at(-1)?.match(/^exit=(\d+)$/)?.[1];
    const guard = lines.find((line) => line.includes("打包守卫自测通过"));
    const smoke = lines.find((line) => line.includes("zip 冒烟通过"));
    const warnings = lines.filter((line, at) => line.includes("warning:") && !lines[at - 1]?.includes("warning:"));
    record(
      "5",
      "构建日志：打包守卫自测通过、运行时包冒烟通过、exit=0",
      Boolean(guard) && Boolean(smoke) && exitCode === "0",
      `守卫${guard ? "过" : "没有那一行"}，冒烟${smoke ? "过" : "没有那一行"}，${exitCode === undefined ? "日志没写到 exit=" : `exit=${exitCode}`}；warning 行 ${warnings.length} 条`,
    );
    for (const line of warnings.slice(0, 20)) console.log(`      ${line.trim().slice(0, 200)}`);
  }

  // 6. SHA-256
  if (installerBuf) record("6", "安装包 SHA-256", true, sha256(installerBuf));

  // 7. 运行时包
  if (!existsSync(RUNTIME_ZIP) || !existsSync(BUNDLED_ZIP)) {
    record("7a", "仓库的运行时包和进包的那份一致", false, `${existsSync(RUNTIME_ZIP) ? "" : "没有 third_party/pi-runtime.zip；"}${existsSync(BUNDLED_ZIP) ? "" : "没有 target/release/_up_/third_party/pi-runtime.zip"}`);
  } else {
    const a = sha256(readFileSync(RUNTIME_ZIP));
    const b = sha256(readFileSync(BUNDLED_ZIP));
    record("7a", "仓库的运行时包和进包的那份一致", a === b, `${a.slice(0, 16)}…（${statSync(RUNTIME_ZIP).size} 字节）`);
  }
  if (opt.skipZipVerify) {
    record("7b", "运行时包解压冒烟", null, "按 --skip-zip-verify 跳过");
  } else {
    const run = spawnSync(process.execPath, [join(root, "scripts", "verify-pi-runtime-zip.mjs")], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const tail = (run.stdout || "").trim().split(/\r?\n/).at(-1) ?? "";
    record("7b", "运行时包解压冒烟", run.status === 0, tail.slice(0, 200));
  }
} catch (error) {
  failure = String(error?.message ?? error);
}

const failed = results.filter((item) => item.pass === false);
console.log(`[check-installer] ${failure ? `中途出错：${failure}` : `过 ${results.filter((item) => item.pass === true).length}、不过 ${failed.length}、跳过 ${results.filter((item) => item.pass === null).length}`}`);
if (opt.json) writeFileSync(opt.json, JSON.stringify({ version: checkedVersion, at: new Date().toISOString(), failure, results }, null, 1), "utf8");
process.exit(failure || failed.length ? 1 : 0);

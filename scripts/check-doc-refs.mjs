#!/usr/bin/env node
/**
 * 文档引用检查：仓库里的 Markdown 和代码注释，「不引用仓库外的东西」「不引用不存在的东西」。
 *
 * 两条全局约束（文件体系改造，交接单第 1 节）：
 *   一、仓库内的内容不得引用仓库外的路径——`develop/`、本机的工作流 skill 目录、Obsidian 库、用户主目录下的具体路径。
 *      别人 clone 下来看不到被引用的东西，只会留下疑问。唯一例外是 `.gitignore` / `.zcodeignore` 里的忽略规则本身
 *      （那是在声明「这个目录不在仓库里」），这两个文件整份不查。
 *      程序运行时写到用户目录里的东西不算仓库外引用——产品自己的数据目录（`~/.jishu-hub/`、`~/.jishu-agent/`），
 *      以及它替别的智能体读写的目录（`~/.claude/`、`~/.codex/`、`~/.agents/skills`）：那是程序的行为，本来就不在仓库里。
 *   二、仓库内的内容不得引用不存在的文件——指向空处的引用比不写更糟。
 *
 * 查的是文档和注释，不是字符串：代码文件先扒出注释（行注释、块注释、文档注释），字符串字面量里的路径是数据
 * （测试夹具里的假路径、界面上的文案），不查。Markdown 整行都查（围栏代码块里只查最不会误报的两条仓库外路径）。
 * 数据文件（json / toml / yaml）当文档查仓库外路径，夹具目录除外；不查「文件存不存在」。
 *
 * 怎么找引用：
 *   - Markdown 里的相对链接 `[..](../x.md#节)`、反引号里的路径；
 *   - 注释里反引号包着的路径，以及从仓库顶层目录 / 文件写起的路径记号（`src/…`、`src-tauri/…`、`scripts/…`、`docs/…`）；
 *     以 `rust:` 开头的记号是「Rust 源码目录下的文件」的简写，按 `src-tauri/src/` 解析；
 *   - 带 `*` 的按通配处理，通配得到就算存在；最后一节没有扩展名又不是现成目录的记号（多半是模块路径的省写）不判定；
 *   - 仓库里找不到、但引擎子模块（`third_party/pi/`）里有的路径记号，按引擎里的路径算（改动记录和打包说明里常这样写）；
 *   - 落在被 git 忽略的目录里的（构建产物、运行时才生成的文件）不判定；
 *   - 历史记录里引用早就删掉的文件，在同一行紧跟「已删除 / 已随旧任务实现删除 / 已改名」这类说明的，不算悬空。
 *   仓库顶层有哪些目录和文件，从 git 管的文件名里读，不写死。
 *
 * 扫哪些文件：git 管的 + 没被忽略的新文件（`git ls-files --cached --others --exclude-standard`）里文本类的那一部分；
 * `--tracked` 只扫 git 管的。`third_party/` 是引擎子模块，不扫。
 *
 * 假阳性登记在下面的 ALLOW 里（一行一条，写明为什么不查）。每加一条都要写清楚理由；
 * 能用更窄的写法（只放过某个文件里的某一种写法）就不要放宽到整份文件。
 *
 * 用法：node scripts/check-doc-refs.mjs [--tracked] [--verbose]
 * 退出码：0 没有问题；1 有问题（逐条打印 `文件:行 → 引用 → 原因`）；2 脚本自己出错。
 * pre-push 每次推送都会跑它（`scripts/pre-push.mjs`）。
 */
import { spawnSync } from "node:child_process";
import { globSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[check-doc-refs]";
const TRACKED_ONLY = process.argv.includes("--tracked");
const verbose = process.argv.includes("--verbose");

/** 扫描的文本后缀；不在表里的文件不看。 */
const TEXT_EXT = new Set([
  ".md",
  ".mdx",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".ps1",
  ".sh",
  ".nsh",
  ".html",
  ".css",
  ".json",
  ".toml",
  ".yml",
  ".yaml",
]);
const DATA_EXT = new Set([".json", ".toml", ".yml", ".yaml"]);
/** 整份不看的文件（规则见文件头）。 */
const SKIP_FILES = new Set([".gitignore", ".zcodeignore", "package-lock.json"]);
/** 整棵不看的目录。 */
const SKIP_DIRS = ["third_party/"];
/** 数据夹具目录：里面的路径是测试数据。 */
const FIXTURE_DIRS = ["/__fixtures__/", "/fixtures/", "/__test__/", "/test-data/"];

/**
 * 假阳性登记。`file` 是针对仓库根的 glob，`has` 是这一行必须含有的字面量（不写 = 这个文件里全部放过），
 * `pattern` 是要放过的引用的正则（不写 = 全部放过），`kind` 限定只放过哪一类问题（不写 = 两类都放）。`reason` 必写。
 */
const ALLOW = [
  { file: "scripts/recover-v081/**", reason: "一次性恢复脚本的文件清单和操作记录，记的是历史仓库和本机会话记录里的内容" },
  { file: "src/features/command-center/task-artifacts.ts", kind: "不存在的文件", pattern: /^docs\/a\.md$/, reason: "注释里举例的项目相对路径，不是文档引用" },
  { file: "src/features/session-kernel/plugins/builtin/artifacts-ledger.ts", kind: "不存在的文件", pattern: /^docs\/a\.md$/, reason: "注释里举例的项目相对路径，不是文档引用" },
  { file: "src-tauri/src/command_center/risk.rs", kind: "不存在的文件", pattern: /^\.\.\/beta\/x\.md$/, reason: "文档注释里举的相对路径例子（方案步骤里的项目相对路径）" },
  { file: "src-tauri/src/agent/skill_deploy.rs", kind: "不存在的文件", pattern: /^scripts\/sub\/deep\.txt$/, reason: "测试注释里描述的夹具文件（测试运行时在临时目录里建）" },
  {
    file: "PI_CHANGE.MD",
    kind: "不存在的文件",
    // 引擎 fork 内部的路径按当时的 fork 结构记；fork 结构后来变了，历史条目不回改
    pattern: /^(src|scripts|packages|dist)\/|^\.\.\/packages\//,
    reason: "引擎 fork 内部的路径，按当时的结构记录",
  },
];

/** 仓库外路径的样子。`develop/` 单独一条：它是本仓库里被忽略的目录（需求与流程文档在里面），别处一律不得引用。 */
const OUTSIDE = [
  { name: "仓库外的 develop/ 目录", pattern: /(?<![\w./\\-])develop\/(?=[\w.\-\u4e00-\u9fff])/ },
  {
    name: "本机的工作流 skill 与智能体配置目录",
    pattern: /~\/\.agents\/skills\/jishu-|\.agents\/skills\/jishu-|~\/\.zcode\/|(?<![\w.])\.zcode\//,
  },
  { name: "Obsidian 库的绝对路径", pattern: /[A-Za-z]:[\\/][^\s"'`|)）]*Obsidian[\\/]|\bObsidian\/graphify\b/ },
  {
    name: "用户主目录下的具体路径",
    // `C:\Users\<名字>\…`、`/Users/<名字>/…`、`/home/<名字>/…`：名字是占位符的不算（带尖括号、花括号、$、「你」，或 name / user / username / xxx 这类示意写法）
    pattern:
      /[A-Za-z]:[\\/]Users[\\/](?![<$"{你]|name[\\/]|user(name)?[\\/]|xxx[\\/])[\w.\-]+[\\/]|\b\/(?:Users|home)\/(?![<$"{你]|name\/|user(name)?\/|xxx\/)[\w.\-]+\//,
  },
];

function git(args) {
  const r = spawnSync("git", args, { cwd: ROOT, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return r.status === 0 ? r.stdout.toString("utf8") : null;
}
const gitFiles = (args) => (git(args) ?? "").split("\0").filter(Boolean);

function listFiles() {
  const tracked = new Set(gitFiles(["ls-files", "-z", "--cached"]));
  const all = TRACKED_ONLY ? [...tracked] : gitFiles(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const roots = new Set();
  for (const f of tracked) {
    const top = f.split("/")[0];
    if (!top.startsWith(".")) roots.add(top);
  }
  const files = [...new Set(all)].filter((f) => !SKIP_DIRS.some((d) => f.startsWith(d)) && !SKIP_FILES.has(f) && TEXT_EXT.has(path.extname(f).toLowerCase())).sort();
  return { files, roots };
}

/** 从代码文件里扒出注释。返回每一行的注释文字（没有注释就是空串）。 */
function extractComments(lines) {
  const out = [];
  let inBlock = false;
  for (const raw of lines) {
    let comment = "";
    let i = 0;
    let quote = null;
    while (i < raw.length) {
      if (inBlock) {
        const end = raw.indexOf("*/", i);
        if (end === -1) {
          comment += raw.slice(i);
          i = raw.length;
        } else {
          comment += raw.slice(i, end);
          i = end + 2;
          inBlock = false;
        }
        continue;
      }
      const ch = raw[i];
      if (quote) {
        if (ch === "\\") i += 2;
        else if (ch === quote) {
          quote = null;
          i += 1;
        } else i += 1;
        continue;
      }
      if (ch === "/" && raw[i + 1] === "/") {
        comment += raw.slice(i + 2);
        break;
      }
      if (ch === "/" && raw[i + 1] === "*") {
        inBlock = true;
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "`" || (ch === "'" && !isRustLifetime(raw, i))) quote = ch;
      i += 1;
    }
    out.push(comment);
  }
  return out;
}

/** Rust 的 `'a` 是生命周期标注，不是字符字面量的开头。 */
function isRustLifetime(raw, i) {
  const rest = raw.slice(i + 1);
  const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
  if (!m) return false;
  const after = rest[m[1].length];
  return after === undefined || after === ">" || after === "," || after === ")" || after === ";" || after === " " || after === ":";
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PATH_CHARS = "[\\w.\\-\\u4e00-\\u9fff]+";
/** 「这个文件已经没了」的说明：紧跟在路径后面（`….rs`（已随旧任务实现删除））。 */
const GONE_NOTE = /已(经)?[^，。;；\n]{0,16}(删除|删掉|移除|不存在|改名|退役|拆掉)/;

/** 去掉路径记号前后粘连的标点、行号、锚点。 */
function cleanToken(raw) {
  let t = raw.replace(/^[\s"'`(<\[（「『*_|]+/, "").replace(/[\s"'`>)\]）」』*,;:，。；：|]+$/, "");
  t = t.replace(/:\d+(-\d+)?$/, ""); // file.rs:123
  t = t.replace(/#.*$/, ""); // 锚点
  return t.replace(/:\d+$/, "");
}

/** 路径（或它所在的目录）是不是被 git 忽略的。git check-ignore 对不存在的路径也按规则答。 */
const ignoredCache = new Map();
function isIgnored(p) {
  const key = p.replace(/\\/g, "/");
  if (!ignoredCache.has(key)) ignoredCache.set(key, git(["check-ignore", "-q", key]) !== null);
  return ignoredCache.get(key);
}

/** 文件 / 目录在不在。返回 true / false；不判定的返回 null。 */
function exists(token) {
  const t = token.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!t) return true;
  if (t.includes("*")) return globSync(t, { cwd: ROOT }).length > 0;
  if (existsSync(path.join(ROOT, t))) return true;
  const dir = path.posix.dirname(t);
  if (dir && dir !== "." && !t.startsWith("../") && isIgnored(`${dir}/`)) return null; // 落在被忽略的目录里：运行时才生成的文件
  // 最后一节没有扩展名：多半是模块路径的省写，不当作文件引用
  if (path.posix.extname(path.posix.basename(t)) === "") return null;
  // 有「扩展名」但不是文件该有的那种（v0.10.1、foo.bar 这类名字）：判不了
  if (!/^\.[a-z]{1,6}$/i.test(path.posix.extname(t))) return null;
  return false;
}

function main() {
  const { files, roots } = listFiles();
  const rooted = new RegExp(`(?<![\\w./\\\\-])(?:${[...roots].sort((a, b) => b.length - a.length).map(escapeRe).join("|")})(?:/${PATH_CHARS})*`, "g");
  const backticked = /`((?:\.{1,2}\/|rust:)?[A-Za-z0-9_.\-\u4e00-\u9fff/\\]+)`/g;
  const mdLink = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  // glob 在 Windows 上回的是反斜杠路径，统一成正斜杠再比
  const allow = ALLOW.map((a) => ({ ...a, files: new Set(globSync(a.file, { cwd: ROOT }).map((f) => f.replace(/\\/g, "/"))) }));
  const findings = [];

  for (const file of files) {
    const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
    const ext = path.extname(file).toLowerCase();
    const isMd = ext === ".md" || ext === ".mdx";
    const isData = DATA_EXT.has(ext);
    const texts = isMd ? lines : isData ? lines : extractComments(lines);
    let fence = null;
    lines.forEach((raw, i) => {
      let text = texts[i];
      let fenced = false;
      if (isMd) {
        const m = /^\s*(`{3,}|~{3,})/.exec(raw);
        if (m) {
          if (fence === null) fence = m[1][0];
          else if (m[1][0] === fence) fence = null;
          return;
        }
        fenced = Boolean(fence);
      }
      const pass = (token, kind) => allow.some((a) => a.files.has(file) && (!a.kind || a.kind === kind) && (!a.has || raw.includes(a.has)) && (!a.pattern || a.pattern.test(token)));
      const hit = (kind, token, reason) => {
        if (!pass(token, kind)) findings.push({ file, line: i + 1, kind, token, reason });
      };
      if (FIXTURE_DIRS.some((d) => file.includes(d))) return;
      for (const o of OUTSIDE) {
        if (fenced && !/develop|Obsidian/.test(o.name)) continue;
        const m = o.pattern.exec(text);
        if (m) hit("仓库外路径", m[0], o.name);
      }
      if (isData) return;
      const tokens = new Set();
      for (const re of [backticked, rooted]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text))) tokens.add(cleanToken(m[1] ?? m[0]));
      }
      if (isMd && !fenced) {
        mdLink.lastIndex = 0;
        let m;
        while ((m = mdLink.exec(text))) tokens.add(cleanToken(m[1]));
      }
      for (const token of tokens) {
        if (!token || token.startsWith("http") || token.startsWith("mailto:") || token.startsWith("#")) continue;
        if (/[<>{}$]/.test(token)) continue; // 带占位符的模板写法
        let target = token;
        let reason;
        if (token.startsWith("rust:")) {
          target = `src-tauri/src/${token.slice(5)}`;
          reason = `按 rust: 简写解析到 src-tauri/src/ 下，文件不存在（${target}）`;
        } else if (token.startsWith("./") || token.startsWith("../")) {
          if (!path.posix.extname(token) && !token.endsWith("/")) continue;
          target = path.posix.normalize(path.posix.join(path.posix.dirname(file), token));
          reason = `相对路径指向的文件不存在（${target}）`;
        } else {
          if (!roots.has(token.split("/")[0]) || !token.includes("/")) continue;
          reason = "引用的文件不存在";
        }
        if (exists(target) === false && exists(`third_party/pi/${token}`) !== true) {
          // 历史记录里难免引用早就删掉的文件：同一行紧跟「已删除 / 已随…删除 / 已改名」这类说明的，不算悬空——读者不会以为有据可查
          const at = text.indexOf(token);
          const after = at >= 0 ? text.slice(at + token.length, at + token.length + 32) : "";
          if (GONE_NOTE.test(after)) continue;
          hit("不存在的文件", token, reason);
        }
      }
    });
  }

  for (const f of findings) console.log(`${f.file}:${f.line} → ${f.token} → [${f.kind}] ${f.reason}`);
  const outside = findings.filter((f) => f.kind === "仓库外路径").length;
  console.log(`${TAG} 扫了 ${files.length} 个文件${TRACKED_ONLY ? "（只算 git 管的）" : ""}：仓库外路径 ${outside} 处，不存在的文件 ${findings.length - outside} 处`);
  if (verbose) console.log(`  顶层记号：${[...roots].sort().join("、")}`);
  return findings.length ? 1 : 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error(`${TAG} 脚本出错：${e?.stack || e}`);
  process.exit(2);
}

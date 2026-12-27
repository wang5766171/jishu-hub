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
 *   - 章节引用：紧挨着文档名写的（文档名后面直接跟章节号和标题，用引号包着）编号要在、标题要对；
 *     只写章节名不写号的也是。
 *   - 文件名的大小写要和仓库里记的一致（Windows 不分大小写，别的平台分）。
 *   仓库顶层有哪些目录和文件，从 git 管的文件名里读，不写死。
 *
 * 知识库（`docs/knowledge/`）另有三条自家规矩，收录判据写在它的 README 里，这里只管机器查得到的部分：
 *   三、README 的「对应代码版本」要和 `package.json` 的版本一致——版本号一变，知识库就必须重新核对一遍，
 *      不改 README 就推不上去；
 *   四、知识库里不记行号、行数（`L522`、`L1109-1132`、`第 123 行`、`（1867 行）`）——行号随开发漂移，
 *      代码锚点只记「文件 + 符号」；
 *   五、锚点表（表头 `| 主题 | 文件 | 符号 | 说明 |`）里列的文件要存在、符号要在那个文件里搜得到——
 *      符号被改名或删掉后，写着它的那一行会在这里报出来。
 *
 * 扫哪些文件：git 管的 + 没被忽略的新文件（`git ls-files --cached --others --exclude-standard`）里文本类的那一部分；
 * `--tracked` 只扫 git 管的。`third_party/` 是引擎子模块，不扫。
 *
 * 假阳性登记在下面的 ALLOW 里（一行一条，写明为什么不查）。每加一条都要写清楚理由；
 * 能用更窄的写法（只放过某个文件里的某一种写法）就不要放宽到整份文件。
 *
 * 用法：node scripts/check-doc-refs.mjs [--tracked] [--verbose]
 * 退出码：0 没有问题；1 有问题（逐条打印 `文件:行 → 引用 → 原因`）；2 脚本自己出错。
 * 推 master 的时候 pre-push 会跑它（`scripts/pre-push.mjs`）。
 */
import { existsSync, globSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURE_DIRS, extractComments, git, listFiles } from "./lib/doc-scan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[check-doc-refs]";
const TRACKED_ONLY = process.argv.includes("--tracked");
const verbose = process.argv.includes("--verbose");

const DATA_EXT = new Set([".json", ".toml", ".yml", ".yaml"]);
/** 整份不看的文件（规则见文件头）。 */
const SKIP_FILES = [".gitignore", ".zcodeignore", "package-lock.json"];
/** 历史记录：改动记录保留当时的章节号和说法，不查章节引用。 */
const HISTORY = ["PI_CHANGE.MD", "src-tauri/resources/prompts/CHANGELOG.md", "scripts/recover-v081/"];

/** 知识库目录和它的 README（收录判据写在那里）。 */
const KNOWLEDGE_DIR = "docs/knowledge/";
const KNOWLEDGE_README = `${KNOWLEDGE_DIR}README.md`;
/** README 里的「对应代码版本：0.10.1」。 */
const KNOWLEDGE_VERSION = /对应代码版本[：:]\s*v?(\d+\.\d+\.\d+)\b/;
/** 行号、行数的写法。 */
const LINE_NO = /(?<![A-Za-z0-9_])L\d+\b|\bL\d+\s*[-~]\s*L?\d+|第\s*\d+\s*行|[（(，,]\s*\d+\s*行\s*[）)，，]|约\s*\d+\s*行/g;
/** 锚点表的表头。 */
const ANCHOR_HEADER = /^\|\s*主题\s*\|\s*文件\s*\|\s*符号\s*\|\s*说明\s*\|\s*$/;
const ANCHOR_SEPARATOR = /^\|\s*-{3,}\s*(\|\s*-{3,}\s*){3}\|?\s*$/;
const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".css", ".html", ".ps1", ".sh"]);

/**
 * 假阳性登记。`file` 是针对仓库根的 glob，`has` 是这一行必须含有的字面量（不写 = 这个文件里全部放过），
 * `pattern` 是要放过的引用的正则（不写 = 全部放过），`kind` 限定只放过哪一类问题（不写 = 两类都放）。`reason` 必写。
 */
const ALLOW = [
  { file: "scripts/recover-v081/**", reason: "一次性恢复脚本的文件清单和操作记录，记的是历史仓库和本机会话记录里的内容" },
  {
    file: "src/page-jump-probe-contract.test.ts",
    kind: "仓库外路径",
    pattern: /^develop\/$/,
    reason: "探针产物在文档库（develop/ 不进 git）；frames.json 不在时整组跳过、在时才判——用例设计如此",
  },
  { file: "src/features/command-center/task-artifacts.ts", kind: "不存在的文件", pattern: /^docs\/[ab]\.md$/, reason: "注释里举例的智能体命令（write docs/a.md、mv docs/a.md docs/b.md），是项目相对路径的例子，不是文档引用" },
  {
    file: "src/features/session-kernel/plugins/builtin/artifacts-ledger.test.ts",
    kind: "不存在的文件",
    pattern: /^docs\/page\.html$/,
    reason: "注释里举例的智能体命令（write docs/page.html），是项目相对路径的例子，不是文档引用",
  },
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
      /[A-Za-z]:[\\/]Users[\\/](?![<$"{你]|name[\\/]|user(name)?[\\/]|xxx[\\/])[\w.-]+[\\/]|\b\/(?:Users|home)\/(?![<$"{你]|name\/|user(name)?\/|xxx\/)[\w.-]+\//,
  },
  {
    // 需求文档、测试清单的文件名：两位数字加短横线开头的那种，和测试目录下的清单。历史记录（改动记录）里保留当时的写法
    name: "需求与测试清单文档（不在仓库里）",
    pattern: /(?<![\w/.\-])0\d-[^/`\s」』()（）|]{1,24}\.md|(?<![\w/])tests\/06(?:-测试清单)?\.md/,
    skipHistory: true,
  },
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PATH_CHARS = "[\\w.\\-\\u4e00-\\u9fff]+";
/** 「这个文件已经没了」的说明：紧跟在路径后面（`….rs`（已随旧任务实现删除））。 */
const GONE_NOTE = /已(经)?[^，。;；\n]{0,16}(删除|删掉|移除|不存在|改名|退役|拆掉)/;

/** 去掉路径记号前后粘连的标点、行号、锚点。 */
function cleanToken(raw) {
  let t = raw.replace(/^[\s"'`(<[（「『*_|]+/, "").replace(/[\s"'`>)\]）」』*,;:，。；：|]+$/, "");
  t = t.replace(/:\d+(-\d+)?$/, ""); // file.rs:123
  t = t.replace(/#.*$/, ""); // 锚点
  return t.replace(/:\d+$/, "");
}

/**
 * 路径在磁盘上有，大小写还要和仓库里记的一致：Windows 不分大小写，首字母大小写写错的文件名换到别的平台就找不到了。
 * 返回 true（一致）/ false（不一致，`wrongCase` 里是仓库里的写法）/ null（判不了）。
 */
let knownPaths = null;
let wrongCase = null;
function exactCase(t) {
  if (knownPaths === null) knownPaths = new Set((git(ROOT, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]) ?? "").split("\0"));
  if (knownPaths.has(t)) return true;
  // 引擎子模块里的文件 git 不列，逐节对磁盘上的名字
  if (t.startsWith("third_party/pi/")) {
    let dir = ROOT;
    for (const seg of t.split("/")) {
      const names = readdirSync(dir);
      if (names.includes(seg)) dir = path.join(dir, seg);
      else {
        const hit = names.find((n) => n.toLowerCase() === seg.toLowerCase());
        if (hit) wrongCase = `${t.slice(0, t.length - seg.length)}${hit}`;
        return hit ? false : null;
      }
    }
    return true;
  }
  const isDir = statSync(path.join(ROOT, t)).isDirectory();
  if (isDir && [...knownPaths].some((k) => k.startsWith(`${t}/`))) return true;
  const lower = t.toLowerCase() + (isDir ? "/" : "");
  for (const k of knownPaths) {
    if (k.toLowerCase().startsWith(lower)) {
      wrongCase = isDir ? k.slice(0, t.length) : k;
      return false;
    }
  }
  return null; // 落在被忽略的目录里，git 不记，判不了
}

/**
 * 章节引用：「`DEVELOP_READ.MD` 的「§12.1 提交前验证门」」「`scripts/e2e/README.md`「功能脚本与场景脚本」」。
 * 指向的章节还在不在、标题对不对——章节一改号、一改名，写着旧说法的地方就在这里报出来。
 * 只认同一行里、离文档名不远的引用；没写是哪份文档的 `§12.1` 判不了，不报。
 */
const SECTION_REF = /§\s*(\d+(?:\.\d+)*)[.．]?\s*(?:([^\s（(）)「」§][^」”"）)；;。，、\n「]{0,40})([」”"]))?/g;
/** 紧挨着章节引用的文档名：文档名、可选的「的」、章节号，中间只有空白和引号。 */
const DOC_BEFORE_SECTION = /([A-Za-z0-9_.\-\u4e00-\u9fff/]+\.(?:md|MD))`?[\s`]*(?:的)?[\s`]*[「“"']?(?=\s*§\s*\d)/g;
const TITLE_REF = /([A-Za-z0-9_.\-\u4e00-\u9fff/]+\.(?:md|MD))`?\s*(?:的)?\s*「([^「」§]{2,30})」/g;
const headingsCache = new Map();

/** 一份文档的标题：`numbered` 是带编号的（`## 12.1 提交前验证门`），`titles` 是全部标题的文字。 */
function headingsOf(doc) {
  if (headingsCache.has(doc)) return headingsCache.get(doc);
  const info = { numbered: new Map(), titles: [] };
  const p = path.join(ROOT, doc);
  if (existsSync(p)) {
    for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
      const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
      if (!m) continue;
      info.titles.push(m[1]);
      const n = /^(\d+(?:\.\d+)*)[.．]?\s+(.+)$/.exec(m[1]);
      if (n && !info.numbered.has(n[1])) info.numbered.set(n[1], n[2]);
    }
  }
  headingsCache.set(doc, info);
  return info;
}

/** 标题比对面：去掉空白和标点，一方是另一方的前缀就算对（引用可以只写冒号前面那截）。 */
function titleMatches(actual, stated) {
  const norm = (s) => s.replace(/[\s：:，,。.（）()「」“”"'·、；;—-]/g, "");
  const a = norm(actual);
  const b = norm(stated);
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/** 这一行里的章节引用问题。引用归谁：紧挨着文档名的归那份文档；没挨着文档名的，在这份文档自己讲自己时归自己；其余判不了。 */
function sectionRefs(text, file) {
  const out = [];
  const self = headingsOf(file).numbered.size ? file : null;
  /** 写在 `at` 之前、紧挨着的那些文档名里最近的一个。 */
  const docBefore = (at, re) => {
    let best = null;
    for (const m of text.matchAll(re)) {
      if (m.index + m[0].length > at) break;
      best = m[1];
    }
    return best;
  };
  /** 只写了文件名的，先按当前文件旁边找，再按仓库根找；都找不到（同名的好几份）就判不了。 */
  const resolveDoc = (name) => {
    for (const c of [path.posix.normalize(path.posix.join(path.posix.dirname(file), name)), path.posix.normalize(name)]) {
      if (existsSync(path.join(ROOT, c))) return c;
    }
    return null;
  };
  const check = (doc, number, stated) => {
    const target = resolveDoc(doc);
    if (!target) return;
    const info = headingsOf(target);
    if (number !== null) {
      const actual = info.numbered.get(number);
      if (actual === undefined) {
        out.push({ kind: "章节不存在", token: `${doc}「§${number}」`, reason: `${target} 里没有编号为 ${number} 的章节` });
      } else if (stated && !titleMatches(actual, stated)) {
        out.push({ kind: "章节标题不符", token: `${doc}「§${number} ${stated}」`, reason: `${target} 里 §${number} 现在的标题是「${actual}」` });
      }
    } else if (!info.titles.some((t) => titleMatches(t, stated))) {
      out.push({ kind: "章节不存在", token: `${doc}「${stated}」`, reason: `${target} 里没有叫这个名字的章节` });
    }
  };
  let carried = null; // 上一处章节引用归的文档：后面用顿号并列的「§5.2、§9」归同一份
  let carriedEnd = -1;
  for (const m of text.matchAll(SECTION_REF)) {
    // 标题只在写成「§12.1 提交前验证门」这种带收引号的形态时才比对；「§4 能力位」这类只借章节号点一下主题的写法不比
    const stated = m[3] ? m[2] : "";
    const doc = docBefore(m.index, DOC_BEFORE_SECTION) ?? (carried && /^[、，,和与/／\s]*$/.test(text.slice(carriedEnd, m.index)) ? carried : self);
    carried = doc;
    carriedEnd = m.index + m[0].length;
    if (doc) check(doc, m[1], stated);
  }
  for (const m of text.matchAll(TITLE_REF)) {
    check(m[1], null, m[2].trim());
  }
  return out;
}

/** 路径（或它所在的目录）是不是被 git 忽略的。git check-ignore 对不存在的路径也按规则答。 */
const ignoredCache = new Map();
function isIgnored(p) {
  const key = p.replace(/\\/g, "/");
  if (!ignoredCache.has(key)) ignoredCache.set(key, git(ROOT, ["check-ignore", "-q", key]) !== null);
  return ignoredCache.get(key);
}

/** 文件 / 目录在不在。返回 true / false；不判定的返回 null。 */
function exists(token) {
  wrongCase = null;
  const t = token.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!t) return true;
  if (t.includes("*")) return globSync(t, { cwd: ROOT }).length > 0;
  if (existsSync(path.join(ROOT, t))) return exactCase(t);
  const dir = path.posix.dirname(t);
  if (dir && dir !== "." && !t.startsWith("../") && isIgnored(`${dir}/`)) return null; // 落在被忽略的目录里：运行时才生成的文件
  // 最后一节没有扩展名：多半是模块路径的省写，不当作文件引用
  if (path.posix.extname(path.posix.basename(t)) === "") return null;
  // 有「扩展名」但不是文件该有的那种（v0.10.1、foo.bar 这类名字）：判不了
  if (!/^\.[a-z]{1,6}$/i.test(path.posix.extname(t))) return null;
  return false;
}

function main() {
  const { files, roots } = listFiles(ROOT, { trackedOnly: TRACKED_ONLY, skipFiles: SKIP_FILES });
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
      const isHistory = HISTORY.some((h) => file === h || file.startsWith(h));
      for (const o of OUTSIDE) {
        if (o.skipHistory && isHistory) continue;
        if (fenced && !/develop|Obsidian/.test(o.name)) continue;
        const m = o.pattern.exec(text);
        if (m) hit("仓库外路径", m[0], o.name);
      }
      if (isData) return;
      if (!isHistory) for (const r of sectionRefs(text, file)) hit(r.kind, r.token, r.reason);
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
        const missing = exists(target) === false;
        const caseHint = missing ? wrongCase : null; // 下一次 exists() 会把它冲掉，先留下来
        if (missing && exists(`third_party/pi/${token}`) !== true) {
          // 历史记录里难免引用早就删掉的文件：同一行紧跟「已删除 / 已随…删除 / 已改名」这类说明的，不算悬空——读者不会以为有据可查
          const at = text.indexOf(token);
          const after = at >= 0 ? text.slice(at + token.length, at + token.length + 32) : "";
          if (GONE_NOTE.test(after)) continue;
          hit("不存在的文件", token, caseHint ? `大小写和仓库里的写法不一致（仓库里是 ${caseHint}；Windows 不分大小写，别的平台找不到）` : reason);
        }
      }
    });
  }

  findings.push(...checkKnowledge(files));
  for (const f of findings) console.log(`${f.file}:${f.line} → ${f.token} → [${f.kind}] ${f.reason}`);
  const count = (kind) => findings.filter((f) => f.kind === kind).length;
  const sections = count("章节不存在") + count("章节标题不符");
  console.log(
    `${TAG} 扫了 ${files.length} 个文件${TRACKED_ONLY ? "（只算 git 管的）" : ""}：仓库外路径 ${count("仓库外路径")} 处，` +
      `不存在的文件 ${count("不存在的文件")} 处，章节引用 ${sections} 处，知识库版本 ${count("知识库版本")} 处，` +
      `知识库行号 ${count("知识库行号")} 处，锚点表 ${count("锚点表")} 处`,
  );
  if (verbose) console.log(`  顶层记号：${[...roots].sort((a, b) => a.localeCompare(b)).join("、")}`);
  return findings.length ? 1 : 0;
}

/**
 * 知识库的三条规矩（文件头第三 ~ 五条）。返回问题清单。
 * 锚点表里写着已经删掉的文件，归到锚点表这一类（和正文里的悬空引用同一个毛病，只是出处不同）。
 */
function checkKnowledge(files) {
  const out = [];
  const knowledge = files.filter((f) => f.startsWith(KNOWLEDGE_DIR) && /\.mdx?$/i.test(f));
  if (!knowledge.includes(KNOWLEDGE_README)) return out;

  const pkgVersion = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const readme = readFileSync(path.join(ROOT, KNOWLEDGE_README), "utf8").split(/\r?\n/);
  const at = readme.findIndex((l) => KNOWLEDGE_VERSION.test(l));
  const stated = at >= 0 ? KNOWLEDGE_VERSION.exec(readme[at])[1] : null;
  if (stated !== pkgVersion) {
    out.push({
      file: KNOWLEDGE_README,
      line: at >= 0 ? at + 1 : 1,
      kind: "知识库版本",
      token: stated ? `对应代码版本：${stated}` : "（没找到「对应代码版本」这一行）",
      reason: `和 package.json 的版本 ${pkgVersion} 不一致——先把本版本已实现的内容固化进知识库、删掉已作废的，再改这一行`,
    });
  }

  for (const file of knowledge) {
    const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
    lines.forEach((raw, i) => {
      const m = LINE_NO.exec(raw);
      if (m) out.push({ file, line: i + 1, kind: "知识库行号", token: m[0], reason: "知识库不记行号、行数——代码锚点只记「文件 + 符号」" });
    });
    out.push(...checkAnchorTables(file, lines));
  }
  return out;
}

/** 锚点表：表头之后的每一行「文件」要存在、「符号」要能在那个文件里搜到。 */
function checkAnchorTables(file, lines) {
  const out = [];
  const row = (i, kind, token, reason) => ({ file, line: i + 1, kind, token, reason });
  const contents = new Map();
  const text = (p) => {
    if (!contents.has(p)) contents.set(p, readFileSync(path.join(ROOT, p), "utf8"));
    return contents.get(p);
  };
  let i = 0;
  while (i < lines.length) {
    if (!ANCHOR_HEADER.test(lines[i])) {
      i += 1;
      continue;
    }
    if (!ANCHOR_SEPARATOR.test(lines[i + 1] ?? "")) {
      out.push(row(i, "锚点表", lines[i].trim(), "锚点表的第二行要是分隔行（|---|---|---|---|）"));
      i += 1;
      continue;
    }
    i += 2;
    while (i < lines.length && lines[i].trim().startsWith("|")) {
      const cells = lines[i].trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      if (cells.length !== 4) {
        out.push(row(i, "锚点表", lines[i].trim().slice(0, 80), "锚点表每行要有四格：主题 | 文件 | 符号 | 说明（格子里的文字不要带竖线）"));
        i += 1;
        continue;
      }
      const target = cells[1].replace(/^`|`$/g, "");
      if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff/]+$/.test(target)) {
        out.push(row(i, "锚点表", cells[1], "「文件」格只写一个仓库相对路径，反引号包住"));
        i += 1;
        continue;
      }
      const state = exists(target);
      if (state === false) {
        out.push(row(i, "锚点表", target, wrongCase ? `大小写和仓库里的写法不一致（仓库里是 ${wrongCase}）` : "锚点表里的文件不存在"));
        i += 1;
        continue;
      }
      const symbols = cells[2] === "—" ? [] : cells[2].split("、").map((s) => s.replace(/^`|`$/g, "").trim()).filter(Boolean);
      const isDir = target.endsWith("/");
      const isCode = CODE_EXT.has(path.extname(target).toLowerCase());
      if (isDir && symbols.length) out.push(row(i, "锚点表", cells[2], "目录那一行的「符号」格写 —"));
      if (!isDir && isCode && !symbols.length) out.push(row(i, "锚点表", target, "代码文件那一行要写出符号，否则文件改名、内容搬走后这里发现不了"));
      for (const sym of symbols) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(sym)) {
          out.push(row(i, "锚点表", sym, "「符号」格只写标识符本身（字母、数字、下划线），不带括号和参数"));
          continue;
        }
        if (state === true && !new RegExp(`(?<![A-Za-z0-9_])${escapeRe(sym)}(?![A-Za-z0-9_])`).test(text(target))) {
          out.push(row(i, "锚点表", `${target} → ${sym}`, "这个文件里搜不到这个符号（改名了，或者搬到别的文件了）"));
        }
      }
      i += 1;
    }
  }
  return out;
}

try {
  process.exit(main());
} catch (e) {
  console.error(`${TAG} 脚本出错：${e?.stack || e}`);
  process.exit(2);
}

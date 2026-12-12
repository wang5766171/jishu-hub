/**
 * 文档扫描的公共部分：扫哪些文件、怎么从代码里扒出注释、核对写在字符串里的章节引用。
 * `check-doc-refs.mjs`、`check-stale-doc-phrases.mjs`、`guard/run.mjs`、`review-precheck.mjs` 共用，
 * 别的检查脚本要用同一套口径也从这里拿。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** 扫描的文本后缀；不在表里的文件不看。 */
export const TEXT_EXT = new Set([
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

/** 整棵不看的目录（引擎子模块）。 */
export const SKIP_DIRS = ["third_party/"];

/** 数据夹具目录：里面的路径和字样是测试数据。 */
export const FIXTURE_DIRS = ["/__fixtures__/", "/fixtures/", "/__test__/", "/test-data/"];

export function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return r.status === 0 ? r.stdout.toString("utf8") : null;
}

/**
 * 列出要扫的文件：git 管的 + 没被忽略的新文件里文本类的那一部分；`trackedOnly` 只列 git 管的。
 * `skipFiles` 是整份不看的文件名，`skipDirs` 是整棵不看的目录前缀。
 * `roots` 是 git 管的文件里出现过的顶层目录和文件名（不以点开头），用来认「从仓库顶层写起的路径」。
 * 工作区里已经删掉、还没暂存的文件跳过：git 的清单里还有它，盘上已经没有东西可扫。
 */
export function listFiles(root, { trackedOnly = false, skipFiles = [], skipDirs = SKIP_DIRS } = {}) {
  const gitFiles = (args) => (git(root, args) ?? "").split("\0").filter(Boolean);
  const tracked = new Set(gitFiles(["ls-files", "-z", "--cached"]));
  const all = trackedOnly ? [...tracked] : gitFiles(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const roots = new Set();
  for (const f of tracked) {
    const top = f.split("/")[0];
    if (!top.startsWith(".")) roots.add(top);
  }
  const skip = new Set(skipFiles);
  const files = [...new Set(all)].filter(
    (f) =>
      !skipDirs.some((d) => f.startsWith(d)) &&
      !skip.has(f) &&
      TEXT_EXT.has(path.extname(f).toLowerCase()) &&
      existsSync(path.join(root, f)),
  );
  return { files: files.sort(), roots };
}

/** Rust 的 `'a` 是生命周期标注，不是字符字面量的开头。 */
export function isRustLifetime(raw, i) {
  const rest = raw.slice(i + 1);
  const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
  if (!m) return false;
  const after = rest[m[1].length];
  return after === undefined || after === ">" || after === "," || after === ")" || after === ";" || after === " " || after === ":";
}

/**
 * 从代码文件里扒出注释。返回和输入等长的数组，每一项是这一行的注释文字（没有注释就是空串）。
 * 字符串字面量里的 `//`、`/*` 不算注释（测试夹具里的假路径、界面文案都在字符串里）。
 *
 * 单双引号的字符串到行尾一律当作已经结束：Rust 的原始字符串（`r"…\"`）和多行字符串会让「字符串到哪儿结束」认错，
 * 认错一次，后面整份文件的注释就都查不到了——那是比多看一行更大的漏。代价是跨行的普通字符串里若出现 `//`，
 * 那一行会被当成注释，只在那一行。模板字符串（反引号）可以跨行，按真实结束位置算。
 */
export function extractComments(lines) {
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

/**
 * 核对一个章节引用对不对得上现文：`DEVELOP_READ.MD「§12.1 提交前验证门」`。给写在字符串里的出处用——
 * 约束登记表的「出处」、预检脚本里每条扫描的「现行规则」——那些不是注释，`check-doc-refs.mjs` 查不到。
 * 返回 null（对得上；或者不是这种写法，判不了），或者一句说明哪里对不上。
 */
export function sectionRefProblem(root, ref) {
  const m = /^([\w.\-\u4e00-\u9fff/]+\.(?:md|MD))「§(\d+(?:\.\d+)*)\s*([^」]*)」/.exec(String(ref ?? ""));
  if (!m) return null;
  const [, doc, number, stated] = m;
  let text;
  try {
    text = readFileSync(path.join(root, doc), "utf8");
  } catch {
    return `${doc} 不存在`;
  }
  let actual;
  for (const line of text.split(/\r?\n/)) {
    const h = /^#{1,6}\s+(\d+(?:\.\d+)*)[.．]?\s+(.+?)\s*$/.exec(line);
    if (h && h[1] === number) {
      actual = h[2];
      break;
    }
  }
  if (actual === undefined) return `${doc} 里没有编号为 ${number} 的章节`;
  const norm = (s) => s.replace(/[\s：:，,。.（）()「」“”"'·、；;—-]/g, "");
  const want = norm(stated);
  // 引用可以只写标题的前半截，也可以比标题多带几个字（冒号后面的说明）；对不上才是问题
  if (want && !norm(actual).startsWith(want) && !want.startsWith(norm(actual))) return `${doc} 里 §${number} 现在的标题是「${actual}」`;
  return null;
}

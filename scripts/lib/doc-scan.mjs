/**
 * 文档扫描的公共部分：扫哪些文件、怎么从代码里扒出注释。`check-doc-refs.mjs` 和 `check-stale-doc-phrases.mjs`
 * 共用，别的检查脚本要用同一套口径也从这里拿。
 */
import { spawnSync } from "node:child_process";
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
    (f) => !skipDirs.some((d) => f.startsWith(d)) && !skip.has(f) && TEXT_EXT.has(path.extname(f).toLowerCase()),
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
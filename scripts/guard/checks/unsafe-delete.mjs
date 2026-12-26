/**
 * 删除安全基线的守卫（v0.10.3 需求32）：递归删除只走两个入口——Rust 的 `src-tauri/src/safe_delete.rs` 与
 * scripts 的 `scripts/lib/safe-delete.mjs`。
 *
 * 防什么：2026-12-26 任务完成时清理工作树，`git worktree remove` 穿过了工作树里的 develop 目录联接，把链接指向的
 * 用户资料库清空（26,405 个文件）；此前每次任务完成后主检出 node_modules 被清空也是同一机制。任何绕开入口直接
 * 递归删的调用都没有范围检查、不认链接、不进回收站、不留审计。
 *
 * 怎么判：
 * - scripts 下的脚本（.mjs / .js / .ps1 / .sh / .cmd / .bat，results/ 与 node_modules 不扫）里，不是注释的行出现：
 *   `rmSync(… recursive: true` / `fs.rm(… recursive: true` / `rm -rf` / `rm -r ` / `Remove-Item … -Recurse` / `rimraf` /
 *   `rmdir /s` / `shutil.rmtree` 即违规。`mkdirSync` / `cpSync` / `copyFileSync` 这类带 `recursive: true` 的不是删除，不报。
 * - src-tauri/src 下的 .rs 非测试区（`#[cfg(test)]` 的整段不算，注释不算）出现 `remove_dir_all(` 或参数序列
 *   `["worktree", "remove"` 即违规——Rust 侧另有 `src-tauri/tests/safe_delete_guard.rs` 在 `cargo test` 里守同一件事，
 *   这里再扫一遍是让 `npm run guard` 一个人也能看见全貌。
 * - 白名单只有两个入口文件本身。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isRustTestFile, lineSig, rustTestRegions, walkFiles } from "../lib.mjs";

const WHITELIST = new Set(["scripts/lib/safe-delete.mjs", "src-tauri/src/safe_delete.rs"]);
const SCRIPT_EXTS = [".mjs", ".js", ".ps1", ".sh", ".cmd", ".bat"];
const SKIP_DIRS = ["scripts/e2e/results", "node_modules"];

const SCRIPT_PATTERNS = [
  [/rmSync\([^)]*recursive\s*:\s*true/, "rmSync recursive"],
  [/\brm\s+-rf\b/, "rm -rf"],
  [/\brm\s+-r\s+\S/, "rm -r"],
  [/Remove-Item[^\n]*-Recurse/i, "Remove-Item -Recurse"],
  [/\brimraf\b/, "rimraf"],
  [/rmdir\s+\/s/i, "rmdir /s"],
  [/\bfs\.rm\([^)]*recursive\s*:\s*true/, "fs.rm recursive"],
  [/rmtree\(/, "rmtree"],
];

function isCommentLine(text, ext) {
  const t = text.trim();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return true;
  if ((ext === ".ps1" || ext === ".sh" || ext === ".cmd" || ext === ".bat") && t.startsWith("#")) return true;
  return false;
}

export function run(root) {
  const findings = [];
  const seen = new Set();
  const push = (rel, line, text, message) => {
    const sig = lineSig(rel, text);
    const key = `${sig}::${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ file: rel, line, message, sig });
  };

  for (const rel of walkFiles(root, "scripts", SCRIPT_EXTS)) {
    // 守卫自己的定义（判据的正则）与登记表（判据的文字）写的就是这些字样，不是调用
    if (WHITELIST.has(rel) || rel.startsWith("scripts/guard/") || SKIP_DIRS.some((d) => rel.startsWith(d + "/") || rel.startsWith(d + "\\"))) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const ext = path.extname(rel);
    lines.forEach((text, i) => {
      if (isCommentLine(text, ext)) return;
      // 去掉行尾注释再判（字符串里的 "//" 极少出现在删除行上）
      const code = text.replace(/\/\/.*$/, "");
      if (/\b(mkdirSync|cpSync|copyFileSync|copyfile|cp)\(/.test(code) && !/rmSync|fs\.rm\(|rimraf|rmdir|rmtree/.test(code)) return;
      for (const [re, what] of SCRIPT_PATTERNS) {
        if (re.test(code)) {
          push(rel, i + 1, text, `直接递归删除（${what}）——改走 scripts/lib/safe-delete.mjs 的 safeRemove / safeDelete（范围 / 阈值 / 回收站 / 审计）`);
          break;
        }
      }
    });
  }

  for (const rel of walkFiles(root, "src-tauri/src", [".rs"])) {
    if (WHITELIST.has(rel) || isRustTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const regions = rustTestRegions(lines);
    lines.forEach((text, i) => {
      const line = i + 1;
      if (regions.some(([s, e]) => line >= s && line <= e)) return;
      const code = text.replace(/\/\/.*$/, "");
      if (code.includes("remove_dir_all(")) {
        push(rel, line, text, "直接 remove_dir_all——改走 safe_delete::remove_under / remove_under_permanently / delete");
      } else if (code.includes("\"worktree\"") && code.includes("\"remove\"")) {
        push(rel, line, text, "让 git 删工作树（git worktree remove 会穿过目录联接）——改走 git_worktree::remove_as");
      }
    });
  }
  return findings;
}

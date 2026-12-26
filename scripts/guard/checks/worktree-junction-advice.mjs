/**
 * 纪律守卫：工作树 / 仓库目录里禁止建指向外部的链接（目录联接 / 符号链接）——缺依赖就在工作树里 `npm ci`。
 *
 * 防什么：2026-12-26 集中测试「变异检查」那步在工作树里建了 develop 目录联接指向仓库根 develop 链接的真身（用户的资料库），
 * 任务完成时引擎清理工作树，`git worktree remove` 穿过联接把真身目录清空（26,405 个文件，用户用恢复工具全量找回）；
 * 此前每次任务完成后主检出 node_modules 被清空也是同一机制（工作树里的 node_modules 联接指向主检出）。
 * 删除侧的根治在 `unsafe-delete` 那条守卫（删树不进入链接）；这一条守另一半——别再在工作树里建那种链接。
 *
 * 怎么判：
 * - 规矩文档（DEVELOP_READ.MD、scripts/e2e/README.md、AGENTS.md、agent-instruction-guide.md、PACKAGING.md）与 docs/ 下：
 *   同一行里同时出现 node_modules（或 develop）与「目录接合 / 目录联接 / junction / mklink / symlink / 符号链接」的说法即违规
 *   ——写成「缺就在工作树里 npm ci」才算对；
 * - scripts 下的脚本（.mjs / .js / .ps1 / .sh / .cmd，注释不算，results/ 不扫）里建链接的调用（`symlinkSync(` / `symlink(` /
 *   `mklink` / `New-Item -ItemType Junction` / `ln -s`）即违规——仓库里唯一合法的建链接处是 `src-tauri`（Rust，运行时给用户建
 *   CLI shim，不在这个扫描面里）与 `scripts/pack-pi.mjs`（它只**解引用**链接、不建；真要建的另登记理由）。
 *
 * 存量在基线；新出现即拦。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { lineSig, walkFiles } from "../lib.mjs";

const DOCS = ["DEVELOP_READ.MD", "scripts/e2e/README.md", "AGENTS.md", "agent-instruction-guide.md", "PACKAGING.md"];
const SCRIPT_EXTS = [".mjs", ".js", ".ps1", ".sh", ".cmd"];
const LINK_WORDS = /目录接合|目录联接|junction|mklink|symlink|符号链接|目录链接/i;
const TARGET_WORDS = /node_modules|develop\b/;
const CREATE_PATTERNS = [
  [/\bsymlinkSync\s*\(/, "symlinkSync"],
  [/\bsymlink\\s*\(/, "symlink"],
  [/\bmklink\b/i, "mklink"],
  [/New-Item[^\n]*-ItemType\s+Junction/i, "New-Item -ItemType Junction"],
  [/\bln\s+-s\b/, "ln -s"],
];

export function run(root) {
  const findings = [];
  const seen = new Set();
  const push = (rel, line, text, message) => {
    const sig = lineSig(rel, text);
    if (seen.has(sig)) return;
    seen.add(sig);
    findings.push({ file: rel, line, message, sig });
  };

  for (const rel of DOCS) {
    const abs = path.join(root, rel);
    let text;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    text.split(/\r?\n/).forEach((line, i) => {
      // 写了 npm ci、或是在说规矩 / 事故（禁止、不接合、穿过、清空）的不算——只拦把链接当办法的
      if (LINK_WORDS.test(line) && TARGET_WORDS.test(line) && !/npm ci|禁止|不要|绝不|不建|不接合|事故|穿过|清空/.test(line)) {
        push(rel, i + 1, line, "文档里把 node_modules / develop 说成用链接（目录接合 / 联接 / 符号链接）解决——工作树与仓库目录里禁止建指向外部的链接，缺依赖就在工作树里 npm ci");
      }
    });
  }
  for (const rel of walkFiles(root, "docs", [".md"])) {
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (LINK_WORDS.test(line) && TARGET_WORDS.test(line) && !/npm ci|禁止|不要|绝不|不建/.test(line)) {
        push(rel, i + 1, line, "知识库文档把 node_modules / develop 说成用链接解决——工作树与仓库目录里禁止建指向外部的链接，缺依赖就在工作树里 npm ci");
      }
    });
  }
  for (const rel of walkFiles(root, "scripts", SCRIPT_EXTS)) {
    if (rel.startsWith("scripts/e2e/results") || rel.includes("node_modules") || rel.startsWith("scripts/guard/")) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("#")) return;
      for (const [re, what] of CREATE_PATTERNS) {
        if (re.test(line)) {
          push(rel, i + 1, line, `脚本里建链接（${what}）——工作树 / 仓库目录里禁止建指向外部的链接；要实体拷贝就 cpSync`);
          break;
        }
      }
    });
  }
  return findings;
}

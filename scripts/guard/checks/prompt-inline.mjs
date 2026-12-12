/**
 * 话术文件化检查：内部提示词正文只存 src-tauri/resources/prompts/，不内联回代码。
 *
 * 防什么：话术正文内联回代码，改一句话就要重新编译发版，还绕开了话术变更的三件套
 * （改话术文件、改单源模块里的版本号、在 prompts/CHANGELOG.md 记一行）；目录消失或被清空，
 * 说明有人把话术搬走了或删了。
 *
 * 怎么判，两件事：
 * - `src-tauri/resources/prompts/` 目录不存在，或里面没有 .md 文件 → 报一条（file 记目录路径，line 0）；
 * - `src-tauri/src` 下非测试 .rs（跳过 cfg(test) 区）的字符串字面量（注释不算）里，一段字面量的
 *   汉字（[\u4e00-\u9fff]）达到 12 个 → 报「长中文串疑似话术内联」。长中文串只是疑似——界面报错文案
 *   可留，内部提示词正文必须文件化，命中人工分清是话术还是界面文案。
 *
 * 哪些不查：测试文件与 cfg(test) 区（守卫用例合法列举坏写法）；src-tauri/resources/ 下话术文件
 * 本身的正文（那是话术的合法住处）；12 个汉字是「成段话术」的经验阈值，短的界面文案与标识符
 * 不在此列。
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { isRustTestFile, lineSig, rustTestRegions, stringLiterals, walkFiles } from "../lib.mjs";

const PROMPTS_DIR = "src-tauri/resources/prompts";
const CJK = /[\u4e00-\u9fff]/g;
const CJK_THRESHOLD = 12;

export function run(root) {
  const findings = [];

  let hasMd = false;
  try {
    hasMd = readdirSync(path.join(root, PROMPTS_DIR)).some((n) => n.endsWith(".md"));
  } catch {
    hasMd = false; // 目录不存在也走这里
  }
  if (!hasMd) {
    findings.push({
      file: `${PROMPTS_DIR}/`,
      line: 0,
      message: "话术目录缺失或没有话术文件——内部提示词正文只存 src-tauri/resources/prompts/",
      sig: lineSig(`${PROMPTS_DIR}/`, ""),
    });
  }

  for (const rel of walkFiles(root, "src-tauri/src", [".rs"])) {
    if (isRustTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const testRegions = rustTestRegions(lines);
    for (const { line, text } of stringLiterals(lines, true)) {
      if (testRegions.some(([s, e]) => line >= s && line <= e)) continue;
      const cjkCount = text.match(CJK)?.length ?? 0;
      if (cjkCount < CJK_THRESHOLD) continue;
      findings.push({
        file: rel,
        line,
        message: "长中文串疑似话术内联（界面报错文案可留，内部提示词正文必须文件化）",
        sig: lineSig(rel, lines[line - 1]),
      });
    }
  }
  return findings;
}

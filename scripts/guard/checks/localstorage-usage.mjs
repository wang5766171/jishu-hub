/**
 * localStorage 使用点检查：浏览器本地存储只作显示层缓存，记录类数据优先 SQLite。
 *
 * 防什么：记录 / 统计 / 审计类数据落浏览器本地存储，会随「清除浏览器数据」一起没、换设备不同步、
 * 也没进 Hub 的持久化与备份体系；这类数据该落 SQLite。机器分不清一处使用是显示层缓存（布局、字号、
 * 展开态这类，丢了最多回到默认）还是记录类数据，所以全量报、存量进基线，命中由评审逐条定性。
 *
 * 怎么判：`src` 下非测试 .ts/.tsx 的代码行（注释不算）出现 `localStorage.` 或 `localStorage[`，
 * 一行报一条。读和写都是使用点——读旧值再决定行为同样是在依赖本地存储里的数据。
 *
 * 哪些不查：测试文件（守卫用例合法列举坏写法）；只认 localStorage 这个全局对象的直接使用点，
 * 若日后出现统一封装，封装文件本身的使用点照报，业务侧经封装的间接使用不在本条口径内。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isFrontTestFile, lineSig, stripComments, walkFiles } from "../lib.mjs";

const USAGE = /localStorage\s*\.|\blocalStorage\[/;

export function run(root) {
  const findings = [];
  for (const rel of walkFiles(root, "src", [".ts", ".tsx"])) {
    if (isFrontTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    stripComments(lines, false).forEach((text, i) => {
      if (!USAGE.test(text)) return;
      findings.push({
        file: rel,
        line: i + 1,
        message: "localStorage 使用点（显示层缓存合法；记录 / 统计 / 审计类数据应落 SQLite）",
        sig: lineSig(rel, lines[i]),
      });
    });
  }
  return findings;
}

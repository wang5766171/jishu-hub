/**
 * 注入标记单源检查：注入到会话里的标记（形如 `<JISHU-TOOL-PLUGINS>` 的 JISHU- 大写横线字样）
 * 只能在一处定义，别处引用常量，不得各写各的字面量。
 *
 * 防什么：回放剥离按标记逐字匹配，两处写法差一个字符，注入的块就剥不掉、或别人的块被误剥——
 * 标记的拼写是前后端与历史会话之间的硬契约，不是可以随手重打的字符串。
 *
 * 怎么判：扫代码里的**字符串字面量**（注释里提一嘴不算），出现标记字样即违规。
 * 旧格式的小写标记（jishu-tool-plugins / jishu-mcp-hint / jishu-image-dispatch，按整词匹配）同样报
 * ——历史兼容剥离已裁决移除，把这些字样加回来就是让剥离兜底回潮。
 * 单源有两处，语言各一：
 * - Rust：`src-tauri/src/agent/internal_prompts.rs`（标记对的 pub const 全部集中在这里）；
 * - 前端：`src/lib/equip-segments.ts`（装备推荐块的标记对常量，前端拿不到 Rust 常量，两处是同一约定在两侧的落点）。
 *
 * 哪些不查：
 * - 两个单源文件本身；测试文件与 Rust 的 cfg(test) 区（测试夹具里造注入块是刻意的）；
 * - `src-tauri/resources/` 的话术与文档、`docs/`——文档不是代码，标记在话术正文里是内容的一部分；
 * - 只扫 `src-tauri/src` 与 `src` 的源码（.rs / .ts / .tsx）。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isFrontTestFile, isRustTestFile, lineSig, rustTestRegions, stringLiterals, walkFiles } from "../lib.mjs";

/** 注入标记的字样：JISHU- 后跟大写字母数字段、横线相连（`[JISHU-TASK:`、`<JISHU-EQUIP-RECOMMEND>` 都命中）。 */
const MARKER = /JISHU-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*/g;

/** 旧格式的小写标记：按整词匹配，出现即「历史兼容剥离已裁决移除」的兜底回潮。 */
const LEGACY_MARKER = /\b(?:jishu-tool-plugins|jishu-mcp-hint|jishu-image-dispatch)\b/g;

/** 两个单源（仓库相对路径）：标记常量就住在这里，本身不查。 */
const SINGLE_SOURCES = new Set(["src-tauri/src/agent/internal_prompts.rs", "src/lib/equip-segments.ts"]);

export function run(root) {
  const findings = [];
  const seen = new Set();

  const scanFile = (rel) => {
    const abs = path.join(root, rel);
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    const isRust = rel.endsWith(".rs");
    const testRegions = isRust ? rustTestRegions(lines) : [];
    for (const { line, text } of stringLiterals(lines, isRust)) {
      if (testRegions.some(([s, e]) => line >= s && line <= e)) continue;
      const hits = [...text.matchAll(MARKER), ...text.matchAll(LEGACY_MARKER)];
      for (const m of hits) {
        const sig = lineSig(rel, lines[line - 1]);
        const key = `${sig}::${m[0]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const legacy = m[0][0] === "j";
        findings.push({
          file: rel,
          line,
          message: legacy
            ? `旧格式注入标记「${m[0]}」——历史兼容剥离已裁决移除，不得加回`
            : `注入标记「${m[0]}」写成字面量——引用单源常量（Rust：agent/internal_prompts.rs；前端：lib/equip-segments.ts）`,
          sig,
        });
      }
    }
  };

  for (const rel of walkFiles(root, "src-tauri/src", [".rs"])) {
    if (SINGLE_SOURCES.has(rel) || isRustTestFile(rel)) continue;
    scanFile(rel);
  }
  for (const rel of walkFiles(root, "src", [".ts", ".tsx"])) {
    if (SINGLE_SOURCES.has(rel) || isFrontTestFile(rel)) continue;
    scanFile(rel);
  }
  return findings;
}

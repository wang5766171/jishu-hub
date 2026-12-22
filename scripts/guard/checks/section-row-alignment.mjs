/**
 * 区块标题行「标题 + 两端对齐 + 操作」的手写检查（v0.10.3 需求17）。
 *
 * 防什么：区块标题行必须用共用件 `SectionHeaderRow`（src/components/ui/section-header-row.tsx）——
 * 主操作紧跟标题右边，不两端对齐、行尾不放东西（确认74）。再手写「标题 + 两端对齐 + 操作」
 * 的行（flex justify-between 容器里放 SectionTitle 或 h3），窗口一宽操作被甩到最右，
 * 看不出它管哪一组——就是 v0.10.3 需求17 要根治的样子。
 *
 * 怎么判：扫 `src/` 下的 .tsx（`*.test.*` 不扫），一行里出现 `justify-between` 时向下看 6 行：
 *   - 出现 `<SectionTitle` 或 `<h3`（区块标题，16px 二级标题那一档）→ 违规，一处一条；
 *   - 途中先出现 `data-setting-row`（设置行共用件的标记——「说明在左控件在右」是设置行的
 *     结构本身，不算标题行两端对齐）→ 不报；
 *   - 页级标题行不误伤：页标题是 h2（18px），保存 / 测试等页级操作放页头行右边是
 *     v0.8.0 需求9 定的（合法）——h2 不在判据里。
 *
 * 哪些不查：卡片内部的小节行用 Label 不用 SectionTitle/h3（初筛归「卡片内部的头部」，
 * 不在本需求范围）；`*.test.*` 里的写法是测试替身，不是界面。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { lineSig } from "../lib.mjs";

const LOOKAHEAD = 6;
const TITLE_MARK = /<SectionTitle\b|<h3\b/;

function walkTsx(dir, rel, out) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const abs = path.join(dir, entry);
    const childRel = `${rel}/${entry}`;
    if (statSync(abs).isDirectory()) walkTsx(abs, childRel, out);
    else if (/\.tsx$/i.test(entry) && !/\.test\.tsx$/i.test(entry)) out.push(childRel);
  }
  return out.sort();
}

export function run(root) {
  const findings = [];
  for (const rel of walkTsx(path.join(root, "src"), "src", [])) {
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    lines.forEach((text, i) => {
      if (!text.includes("justify-between")) return;
      if (text.includes("data-setting-row")) return;
      for (let j = i + 1; j <= Math.min(i + LOOKAHEAD, lines.length - 1); j++) {
        if (lines[j].includes("data-setting-row")) return;
        if (TITLE_MARK.test(lines[j])) {
          findings.push({
            file: rel,
            line: i + 1,
            message:
              "区块标题行手写了两端对齐——主操作应紧跟标题（用 SectionHeaderRow 共用件，见 v0.10.3 需求17）",
            sig: lineSig(rel, lines[i]),
          });
          return;
        }
      }
    });
  }
  return findings;
}

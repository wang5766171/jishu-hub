/**
 * 端到端脚本按调色板类名找元素的检查：`scripts/e2e/` 下的脚本（注释不算）出现 Tailwind 调色板类名即违规。
 *
 * 防什么：用例靠「长得像不像」找元素——按写死的颜色类名去找待发送区的那一行、会话行行首的状态点。
 * 主题换一次颜色（调色板类换成主题令牌），类名没了，这些用例一起找不到元素、一起红，产品却没有任何问题；
 * 而要模型才跑得起来的场景包平时不跑，坏了要等到下一轮集中测试才发现。找元素按稳定的标记：
 * `data-*`、角色、可见文字。
 *
 * 怎么判：扫 `scripts/e2e/` 下的 .mjs / .ps1（`results/` 是运行产物，不扫），一行里出现调色板类名、
 * 且这一行不是注释（`//`、`*`、`#`、`rem` 开头），一行报一条。类名的样子：bg / text / border / ring /
 * fill / stroke / outline / divide / accent / caret / shadow 之一，后跟 black、white 或 Tailwind 的色名，
 * 可带数字档（-500）和透明度（/5）。
 *
 * 哪些不查：注释里顺口提到的；`scripts/guard/` 自己（颜色检查的规则里就要写这些类名）。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { lineSig } from "../lib.mjs";

const UTILITIES = "bg|text|border|ring|fill|stroke|outline|divide|accent|caret|shadow";
const COLORS =
  "white|black|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const PALETTE_CLASS = new RegExp(
  `(?<![\\w-])(?:hover:|focus:|dark:)?(?:${UTILITIES})-(?:${COLORS})(?:-\\d{2,3})?(?:/\\d{1,3})?(?![\\w-])`,
  "g",
);
const COMMENT = /^\s*(?:\/\/|\*|\/\*|#|rem\b)/;

/** 列出 scripts/e2e 下的脚本（`results/` 是运行产物，整棵不看）。 */
function walkScripts(dir, rel, out) {
  for (const entry of readdirSync(dir)) {
    if (entry === "results" || entry === "node_modules") continue;
    const abs = path.join(dir, entry);
    const childRel = `${rel}/${entry}`;
    if (statSync(abs).isDirectory()) walkScripts(abs, childRel, out);
    else if (/\.(mjs|ps1)$/i.test(entry)) out.push(childRel);
  }
  return out.sort();
}

export function run(root) {
  const findings = [];
  for (const rel of walkScripts(path.join(root, "scripts", "e2e"), "scripts/e2e", [])) {
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    lines.forEach((text, i) => {
      if (COMMENT.test(text)) return;
      const m = PALETTE_CLASS.exec(text);
      PALETTE_CLASS.lastIndex = 0;
      if (!m) return;
      findings.push({
        file: rel,
        line: i + 1,
        message: `按调色板类名「${m[0]}」找元素——换成稳定的标记（data-*、角色、可见文字）`,
        sig: lineSig(rel, lines[i]),
      });
    });
  }
  return findings;
}

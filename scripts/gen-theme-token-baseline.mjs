#!/usr/bin/env node
/**
 * 重新生成设计令牌基线（v0.10.1 需求1）：把某个提交上的 src/index.css 里
 * 三个主题（浅色 / colorful / dark）的每个变量都解析到底，写进
 * src/theme-tokens.baseline.json。守卫在 src/theme-tokens.test.ts。
 *
 * 用法：
 *   node scripts/gen-theme-token-baseline.mjs <提交号|分支|标签>      # 该提交上的 index.css
 *   node scripts/gen-theme-token-baseline.mjs --worktree             # 工作区当前的 index.css
 *
 * 只在**故意**改颜色取值的时候用（改完配截图对照；改动面大的先用
 * scripts/compare-theme-token-baselines.mjs 逐令牌看差了多少）；纯重构不需要——那正是守卫要拦的。
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { THEMES, ROOT, baselineOf, readCss } from "./lib/theme-tokens.mjs";

const rev = process.argv[2];
if (!rev) {
  console.error("用法：node scripts/gen-theme-token-baseline.mjs <提交号> | --worktree");
  process.exit(2);
}

let css;
try {
  css = readCss(rev);
} catch (e) {
  console.error(`取不到「${rev}」上的 src/index.css：${e.message.split("\n")[0]}`);
  process.exit(2);
}
const out = baselineOf(css);

const target = join(ROOT, "src", "theme-tokens.baseline.json");
writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`基线已写入 src/theme-tokens.baseline.json（来源：${rev}）`);
for (const theme of THEMES) console.log(`  ${theme}: ${Object.keys(out[theme]).length} 个变量`);

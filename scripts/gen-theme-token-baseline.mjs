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
 * 只在**故意**改颜色取值的时候用（改完配截图对照）；纯重构不需要——那正是守卫要拦的。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const THEMES = ["light", "colorful", "dark"];
/** 已退役的变量不进基线。 */
const RETIRED = /--task-(canvas|node|edge)-/;

function topLevelBlocks(css) {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = [];
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  let prelude = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") {
      if (depth === 0) {
        prelude = src.slice(preludeStart, i).trim();
        bodyStart = i + 1;
      }
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        blocks.push({ prelude, body: src.slice(bodyStart, i) });
        preludeStart = i + 1;
      }
    } else if (ch === ";" && depth === 0) {
      preludeStart = i + 1;
    }
  }
  return blocks;
}

function declarations(body) {
  const out = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

function tokenMaps(css) {
  const light = {};
  const colorful = {};
  const dark = {};
  for (const { prelude, body } of topLevelBlocks(css)) {
    const decls = declarations(body);
    if (/^(:root|@theme\b)/.test(prelude)) Object.assign(light, decls);
    else if (prelude === '[data-theme="colorful"]') Object.assign(colorful, decls);
    else if (prelude === '[data-theme="dark"]') Object.assign(dark, decls);
  }
  return { light, colorful: { ...light, ...colorful }, dark: { ...light, ...dark } };
}

function resolveToken(map, key, seen = new Set()) {
  const value = map[key];
  if (value === undefined) throw new Error(`缺变量 ${key}`);
  if (seen.has(key)) throw new Error(`循环引用 ${key}`);
  const next = new Set(seen).add(key);
  return value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_m, name) => resolveToken(map, name, next));
}

function sorted(map) {
  return Object.fromEntries(Object.keys(map).sort().map((k) => [k, map[k]]));
}

const rev = process.argv[2];
if (!rev) {
  console.error("用法：node scripts/gen-theme-token-baseline.mjs <提交号> | --worktree");
  process.exit(2);
}
const css =
  rev === "--worktree"
    ? readFileSync(join(ROOT, "src", "index.css"), "utf8")
    : execFileSync("git", ["show", `${rev}:src/index.css`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 });

const maps = tokenMaps(css);
const out = {};
for (const theme of THEMES) {
  out[theme] = {};
  for (const key of Object.keys(maps[theme])) {
    if (RETIRED.test(key)) continue;
    out[theme][key] = resolveToken(maps[theme], key);
  }
  out[theme] = sorted(out[theme]);
}

const target = join(ROOT, "src", "theme-tokens.baseline.json");
writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`基线已写入 src/theme-tokens.baseline.json（来源：${rev}）`);
for (const theme of THEMES) console.log(`  ${theme}: ${Object.keys(out[theme]).length} 个变量`);

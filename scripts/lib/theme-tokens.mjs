/**
 * 设计令牌基线两份脚本共用的一份（gen-theme-token-baseline.mjs / compare-theme-token-baselines.mjs）：
 * 把 src/index.css 里三个主题（浅色 / colorful / dark）的变量表解析出来、把 var() 一路代到底。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const THEMES = ["light", "colorful", "dark"];
/** 已退役的变量不进基线。 */
const RETIRED = /--task-(canvas|node|edge)-/;

/** 顶层规则块：{ 选择器或 at-rule 名, 花括号里的内容 }。嵌套块不单独取。 */
export function topLevelBlocks(css) {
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

export function declarations(body) {
  const out = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

/** 三个主题各自的「变量 → 原始声明」表（浅色 = :root 与 @theme 的并集，其余主题在其上覆盖）。 */
export function tokenMaps(css) {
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

/** 把 var(...) 一路代到底。 */
export function resolveToken(map, key, seen = new Set()) {
  const value = map[key];
  if (value === undefined) throw new Error(`缺变量 ${key}`);
  if (seen.has(key)) throw new Error(`循环引用 ${key}`);
  const next = new Set(seen).add(key);
  return value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_m, name) => resolveToken(map, name, next));
}

/** 取某一份 index.css：--worktree = 工作区当前的；别的当成提交号 / 分支 / 标签。 */
export function readCss(source) {
  return source === "--worktree"
    ? readFileSync(join(ROOT, "src", "index.css"), "utf8")
    : execFileSync("git", ["show", `${source}:src/index.css`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 });
}

/** 三个主题各一张「变量 → 解析到底的值」表（键已排序、不含退役变量）。 */
export function baselineOf(css) {
  const maps = tokenMaps(css);
  const out = {};
  for (const theme of THEMES) {
    out[theme] = {};
    for (const key of Object.keys(maps[theme])) {
      if (RETIRED.test(key)) continue;
      out[theme][key] = resolveToken(maps[theme], key);
    }
    out[theme] = Object.fromEntries(Object.keys(out[theme]).sort().map((k) => [k, out[theme][k]]));
  }
  return out;
}

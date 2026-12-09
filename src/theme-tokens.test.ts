/**
 * 设计令牌守卫（v0.10.1 需求1 A1）。
 *
 * `src/index.css` 的令牌分三层：static 原料（只有这一层出现颜色字面值）→
 * alias 语义 → specific 场景；主题只改「原料 → 语义」的映射。这里守四件事：
 *
 * 1. 这一步是纯重构——三个主题下，每个既有变量解析出的值与改造前
 *    （v0.10.0 发版代码 f28d1afb）逐个相同。基线在 `theme-tokens.baseline.json`。
 *    基线重生成过两次，都是有意改颜色。第一次（需求1 B2-4，用户气泡换归属色淡底）有意改掉的只有四个值——
 *    `--message-user-bg` 三个主题各一个（浅色 灰 → 强调色 6%，彩色 实色品牌蓝 → 品牌 12%，暗色 深灰 → 偏蓝深灰）、
 *    彩色下 `--message-user-fg`（白 → 正文字色）。第二次（需求1 D8 丙，原料层的中性色换成蓝灰阶）凡是映射到中性色的
 *    变量都动了，但在用的每个灰前后相差不超过 ΔE 2——逐令牌比前后差多少：
 *    `node scripts/compare-theme-token-baselines.mjs <改之前的提交> --worktree`。那之后新增的令牌也都进了基线。
 * 2. 分层纪律——颜色字面值只出现在 `--static-*` 上；原料只在 index.css 里被引用。
 * 3. 没有悬空引用、没有循环引用；新增的变量只有原料和登记过的新令牌。
 * 4. 旧任务画布变量不再回来（测试清单 B01-CU-2）。
 *
 * 要故意改某个颜色的值：改原料或映射，同时重生成基线
 * （`node scripts/gen-theme-token-baseline.mjs --worktree`），并在批次里留截图对照；
 * 改动面大的时候（比如换一整列原料）先用 `scripts/compare-theme-token-baselines.mjs` 逐令牌看差了多少。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import baseline from "./theme-tokens.baseline.json";

type TokenMap = Record<string, string>;
type Theme = "light" | "colorful" | "dark";

const THEMES: Theme[] = ["light", "colorful", "dark"];
const LIGHT_PRELUDE = /^(:root|@theme\b)/;

/** 这一批落地、还没有消费方的新令牌（HDS Batch 1）。其余新增的只能是 `--static-*`。 */
const NEW_TOKENS = [
  "--border-l1",
  "--border-l2",
  "--border-l3",
  "--border-l4",
  "--hairline-width",
  "--interactive-bg-hover",
  "--interactive-bg-active",
  "--control-fill",
  "--control-fill-hover",
  /* 上面几项在 Tailwind 里的工具类名（border-l1..l4 / bg-hover / bg-active / bg-fill），
     经 @theme inline 直接指向令牌本身 */
  "--color-l1",
  "--color-l2",
  "--color-l3",
  "--color-l4",
  "--color-hover",
  "--color-active",
  "--color-fill",
  "--color-fill-hover",
  /* 字号下限这一档的工具类名 text-2xs（同样经 @theme inline 指向令牌本身；不能叫 text-caption——
     Tailwind 里 text-* 先查颜色，--color-caption 占着那个名字） */
  "--text-2xs",
  /* 浮层材质的毛玻璃（v0.10.1 需求1 A4）：值不是颜色，经工具类 backdrop-menu 使用 */
  "--menu-backdrop",
  /* 弹窗面的底（v0.10.1 需求1 A4-1 补修）：值是两层纯色渐变，经 bg-[image:var(--surface-panel)] 使用 */
  "--surface-panel",
  /* 光效（v0.10.1 需求1 A4-3）：立体三件套与瞬态高光，值是投影；
     --shadow-* 是它们在 Tailwind 里的工具类名（shadow-stroke / lift / panel / prominent / soft） */
  "--elevation-stroke",
  "--elevation-light",
  "--elevation-panel",
  "--elevation-prominent",
  "--elevation-soft",
  "--glow-focus",
  "--glow-hover",
  "--glow-press",
  /* 氛围光斑（v0.10.1 需求1 A4-3）：值是预烘焙的径向渐变，规则 [data-ambient-blob] 里用 */
  "--ambient-blob-a",
  "--ambient-blob-b",
  "--shadow-stroke",
  "--shadow-lift",
  "--shadow-panel",
  "--shadow-prominent",
  "--shadow-soft",
  "--color-caption",
  "--control-h-sm",
  "--control-h-md",
  "--control-h-lg",
  "--row-h",
  "--sidebar-paint-inset",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-6",
  "--font-size-caption",
  "--ease",
  "--ease-out",
  "--ease-spring",
  "--dur-fast",
  "--dur",
  "--dur-slow",
  "--dur-ambient",
  /* 侧栏（v0.10.1 需求1 B2-1，消费方在 components/sidebar）：展开与图标栏两套宽度（随全局字号走，所以是 rem）、
     侧栏唯一那个重按钮的高与圆角；值是长度 */
  "--sidebar-width",
  "--sidebar-rail-width",
  "--sidebar-primary-h",
  "--sidebar-primary-radius",
  /* 标题栏一排的高（v0.10.1 需求1 B2-2 窗框融合，消费方在 components/titlebar）：经 h-(--titlebar-h) 使用；值是长度 */
  "--titlebar-h",
  /* 主题契约 v2 新增的语义变量（v0.10.1 需求1 D-1）：强调色的 ink 角色、状态色的 fill / ink、输入区与代码块的底。
     单源在 src/features/theme/contract.ts；守卫在 contract.test.ts（契约变量在三个基座里都有定义） */
  "--color-primary-ink",
  "--state-ok",
  "--state-ok-ink",
  "--state-warn",
  "--state-warn-ink",
  "--state-err",
  "--state-err-ink",
  "--composer-fill",
  "--code-bg",
  /* 密度（v0.10.1 需求1 D-7）：全局外观偏好，只乘几何令牌（control-h / row-h / space）；值是倍率，
     由 src/hooks/use-density.ts 写在根元素上 */
  "--density",
];

const COLOR_LITERAL = /(^|[\s,(])(hsla?|hwb|lab|lch|oklab|oklch|rgba?|color|color-mix)\(|#[0-9a-f]{3,8}\b/i;
const DEAD_CANVAS = /--task-(canvas|node|edge)-/;

/** 顶层规则块：{ 选择器或 at-rule 名, 花括号里的内容 }。嵌套块不单独取。 */
function topLevelBlocks(css: string): { prelude: string; body: string }[] {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: { prelude: string; body: string }[] = [];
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

function declarations(body: string): TokenMap {
  const out: TokenMap = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

/** 三个主题各自的「变量 → 原始声明」表（浅色 = :root 与 @theme 的并集，其余主题在其上覆盖）。 */
function tokenMaps(css: string): Record<Theme, TokenMap> {
  const light: TokenMap = {};
  const colorful: TokenMap = {};
  const dark: TokenMap = {};
  for (const { prelude, body } of topLevelBlocks(css)) {
    const decls = declarations(body);
    if (LIGHT_PRELUDE.test(prelude)) Object.assign(light, decls);
    else if (prelude === '[data-theme="colorful"]') Object.assign(colorful, decls);
    else if (prelude === '[data-theme="dark"]') Object.assign(dark, decls);
  }
  return { light, colorful: { ...light, ...colorful }, dark: { ...light, ...dark } };
}

/** 把 var(...) 一路代到底。 */
function resolveToken(map: TokenMap, key: string, seen: Set<string> = new Set()): string {
  const value = map[key];
  if (value === undefined) throw new Error(`缺变量 ${key}`);
  if (seen.has(key)) throw new Error(`循环引用 ${key}`);
  const next = new Set(seen).add(key);
  return value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_m, name: string) => resolveToken(map, name, next));
}

/**
 * 颜色归一成 "r,g,b,a"。hsl() 与 hex 写的是同一个颜色时（#ffffff 与 hsl(0 0% 100%)）
 * 要判相等；不是颜色的值（尺寸、时长、字体）原样返回。
 */
function normalize(value: string): string {
  const v = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (v === "transparent") return "0,0,0,0";

  const hex = v.match(/^#([0-9a-f]+)$/);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    const n = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return pack(n[0], n[1], n[2], a);
  }

  const hsl = v.match(/^hsla?\(\s*(-?[\d.]+)(?:deg)?\s+(-?[\d.]+)%\s+(-?[\d.]+)%(?:\s*\/\s*([\d.]+)(%)?)?\s*\)$/);
  if (hsl) {
    const h = (((Number(hsl[1]) % 360) + 360) % 360) / 360;
    const s = Number(hsl[2]) / 100;
    const l = Number(hsl[3]) / 100;
    const a = hsl[4] === undefined ? 1 : Number(hsl[4]) / (hsl[5] ? 100 : 1);
    const f = (n: number) => {
      const k = (n + h * 12) % 12;
      return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    };
    return pack(f(0) * 255, f(8) * 255, f(4) * 255, a);
  }

  const rgb = v.match(/^rgba?\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)(?:\s*\/\s*([\d.]+)(%)?)?\s*\)$/);
  if (rgb) {
    const a = rgb[4] === undefined ? 1 : Number(rgb[4]) / (rgb[5] ? 100 : 1);
    return pack(Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), a);
  }

  return v;
}

function pack(r: number, g: number, b: number, a: number): string {
  return [r, g, b].map((n) => (Math.round(n * 1e4) / 1e4).toFixed(4)).join(",") + `,${Math.round(a * 1e4) / 1e4}`;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|css)$/.test(name) && !/\.test\./.test(name) && name !== "index.css") out.push(full);
  }
  return out;
}

const css = readFileSync(join(__dirname, "index.css"), "utf8");
const current = tokenMaps(css);

describe("设计令牌（src/index.css）", () => {
  it.each(THEMES)("%s：既有变量解析出的值与改造前逐个相同", (theme) => {
    const before = (baseline as Record<Theme, TokenMap>)[theme];
    const mismatches = Object.entries(before)
      .filter(([key, value]) => normalize(resolveToken(current[theme], key)) !== normalize(value))
      .map(([key, value]) => `${key}: 改前 ${value} → 现在 ${resolveToken(current[theme], key)}`);
    expect(mismatches).toEqual([]);
  });

  it.each(THEMES)("%s：既有变量一个没丢", (theme) => {
    const before = (baseline as Record<Theme, TokenMap>)[theme];
    expect(Object.keys(before).filter((key) => !(key in current[theme]))).toEqual([]);
  });

  it("基线里没有旧任务画布变量", () => {
    for (const theme of THEMES) {
      expect(Object.keys((baseline as Record<Theme, TokenMap>)[theme]).filter((k) => DEAD_CANVAS.test(k))).toEqual([]);
    }
  });

  it.each(THEMES)("%s：每个变量都能解析到底，没有悬空引用和循环引用", (theme) => {
    const broken: string[] = [];
    for (const key of Object.keys(current[theme])) {
      try {
        resolveToken(current[theme], key);
      } catch (e) {
        broken.push(`${key}: ${(e as Error).message}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it.each(THEMES)("%s：新增的只有原料和登记过的新令牌", (theme) => {
    const before = (baseline as Record<Theme, TokenMap>)[theme];
    const added = Object.keys(current[theme]).filter((key) => !(key in before));
    expect(added.filter((key) => !key.startsWith("--static-") && !NEW_TOKENS.includes(key))).toEqual([]);
  });

  it("登记过的新令牌都在", () => {
    for (const key of NEW_TOKENS) expect(key in current.light, key).toBe(true);
  });

  it("暗色下描边、交互态、填充反转成白系（与浅色取值不同）", () => {
    for (const key of ["--border-l1", "--border-l2", "--border-l3", "--border-l4", "--interactive-bg-hover", "--interactive-bg-active", "--control-fill", "--control-fill-hover"]) {
      expect(resolveToken(current.dark, key), key).not.toBe(resolveToken(current.light, key));
    }
  });

  it("颜色字面值只出现在原料层（--static-*）上", () => {
    const offenders: string[] = [];
    for (const { prelude, body } of topLevelBlocks(css)) {
      if (!LIGHT_PRELUDE.test(prelude) && !/^\[data-theme=/.test(prelude)) continue;
      for (const [key, value] of Object.entries(declarations(body))) {
        if (key.startsWith("--static-") || value === "transparent") continue;
        if (COLOR_LITERAL.test(value)) offenders.push(`${key}: ${value}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("原料只在 index.css 里被引用，组件不直接消费", () => {
    const offenders = sourceFiles(join(__dirname))
      .filter((file) => /--static-/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(__dirname.length + 1));
    expect(offenders).toEqual([]);
  });

  it("旧任务画布变量清零（B01-CU-2）", () => {
    expect(DEAD_CANVAS.test(css)).toBe(false);
  });
});

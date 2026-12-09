/**
 * 对比度门禁（v0.10.1 需求1 D-3；设计 §3.7.5「一份检查，三处使用，对用户只提示不阻塞」）。
 *
 * 这里是全应用唯一的颜色数学（解析色值、相对亮度、对比度、按对比度调明度）。派生器（derive.ts）
 * 派生时依据的规则和这里检查时依据的规则是同一份——不另抄一套，否则「四处各写一份」的老问题
 * 会在契约内部重演。
 *
 * 同一份 CHECKS（12 对）用在三个地方：
 * - 开发期：派生器全扫描（contrast.test.ts，每次改派生器都跑；数字不过就不能合）；
 * - 高级路径：用户在向导里手改变量，每次改动都查，不达标的那一行内联标红并给建议值；
 * - 已安装的第三方主题：外观页的卡片角落一个警示点，悬停说明哪一对、差多少——不阻塞装载。
 *
 * 派生路径「已经保证可读」却仍要留门禁：设计文档里记过一个反例——实心底上的字从纯黑换成
 * 品牌近黑，只差一个色号，同一张网格就冒出 78 组不达标，肉眼完全看不出来。
 */

/** 颜色：[r, g, b] 取 0~255，a 取 0~1。 */
export type Rgba = [number, number, number, number];

const NAMED: Record<string, Rgba> = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
};

const clamp255 = (n: number) => Math.min(255, Math.max(0, n));
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** 解析一个 CSS 颜色。认得：#rgb / #rgba / #rrggbb / #rrggbbaa、rgb() / rgba() / hsl() / hsla()
 *  （空格或逗号分隔、斜杠透明度都行）、transparent / black / white。认不出的返回 null。 */
export function parseColor(input: string | undefined): Rgba | null {
  if (typeof input !== "string") return null;
  const v = input.trim().toLowerCase();
  if (v in NAMED) return [...NAMED[v]] as Rgba;

  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  if (hex) {
    let digits = hex[1];
    if (digits.length <= 4) digits = [...digits].map((c) => c + c).join("");
    const n = [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
    const a = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1;
    return [n[0], n[1], n[2], a];
  }

  const fn = /^(rgb|rgba|hsl|hsla)\(([^()]*)\)$/.exec(v);
  if (!fn) return null;
  const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length !== 3 && parts.length !== 4) return null;
  const nums = parts.map((p) => parseFloat(p));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const alpha = parts.length === 4 ? (parts[3].endsWith("%") ? nums[3] / 100 : nums[3]) : 1;

  if (fn[1] === "hsl" || fn[1] === "hsla") {
    const [r, g, b] = hslToRgb(((nums[0] % 360) + 360) % 360, clamp01(nums[1] / 100), clamp01(nums[2] / 100));
    return [clamp255(r), clamp255(g), clamp255(b), clamp01(alpha)];
  }
  return [clamp255(nums[0]), clamp255(nums[1]), clamp255(nums[2]), clamp01(alpha)];
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const r1 = r / 255;
  const g1 = g / 255;
  const b1 = b / 255;
  const max = Math.max(r1, g1, b1);
  const min = Math.min(r1, g1, b1);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r1) h = (g1 - b1) / d + (g1 < b1 ? 6 : 0);
  else if (max === g1) h = (b1 - r1) / d + 2;
  else h = (r1 - g1) / d + 4;
  return [h * 60, s, l];
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const hue2rgb = (t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(h / 360 + 1 / 3) * 255, hue2rgb(h / 360) * 255, hue2rgb(h / 360 - 1 / 3) * 255];
}

export function rgbToHex(r: number, g: number, b: number): string {
  return `#${[r, g, b]
    .map((v) => {
      const n = clamp255(Math.round(v));
      return (n < 16 ? "0" : "") + n.toString(16);
    })
    .join("")}`;
}

/** WCAG 相对亮度。 */
export function relativeLuminance([r, g, b]: Rgba): number {
  const lin = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/** 两个不透明颜色的对比度（1 ~ 21）。 */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** 上面一层半透明地压在下面一层上，合成后的颜色。 */
export function compositeOver(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3] + bottom[3] * (1 - top[3]);
  if (a === 0) return [0, 0, 0, 0];
  const mix = (i: number) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a;
  return [mix(0), mix(1), mix(2), a];
}

/** 实心底上的字：纯黑 / 纯白二选一，取对比度高的那个。
 *  必须用纯黑，不能用品牌近黑——黑白二选一的理论最坏点是 4.583:1（高于 4.5 阈值）；换成近黑
 *  最坏点掉到 4.415，会有一批「差一点点不达标」的按钮（设计 §3.7.1，全扫描 3240 组里 78 组）。 */
export function pickOn(fill: Rgba): Rgba {
  const onDark = contrastRatio(NAMED.black, fill);
  const onLight = contrastRatio(NAMED.white, fill);
  return onDark >= onLight ? [...NAMED.black] as Rgba : [...NAMED.white] as Rgba;
}

/**
 * 在固定色相、饱和度下二分明度，找到对 bg 的对比度 ≥ want、离中间明度最近的位置。
 * darken = 往暗处找（返回能达标的最大明度）；否则往亮处找（返回能达标的最小明度）。找不到时返回的值不达标，调用方要自己复核。
 */
export function fitLightness(h: number, s: number, bg: Rgba, want: number, darken: boolean): number {
  const at = (l: number) => contrastRatio(hsl(h, s, l / 100), bg);
  if (at(50) >= want) return 50;
  let lo = 0;
  let hi = 100;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    const ok = at(mid) >= want;
    if (darken) {
      if (ok) lo = mid;
      else hi = mid;
    } else if (ok) hi = mid;
    else lo = mid;
  }
  return darken ? lo : hi;
}

/** hsl（色相 0~360、饱和度 / 明度 0~1）→ 不透明的 Rgba。 */
export function hsl(h: number, s: number, l: number): Rgba {
  const [r, g, b] = hslToRgb(h, s, l);
  return [clamp255(r), clamp255(g), clamp255(b), 1];
}

/* ───── 12 对检查 ───── */

/** 「实心底上的字」没有对应的变量：检查时现算（pickOn）。 */
export const ON_FILL = "on-fill";

export interface ContrastCheck {
  id: string;
  /** 文字侧的变量名，或 ON_FILL。 */
  fg: string;
  /** 底侧的变量名。 */
  bg: string;
  /** 最低对比度。 */
  min: number;
}

/** 前三对是文字层级；中间三对是强调色与气泡；后六对是状态色（文字 / 底色 + 实心底上的字）。 */
export const CONTRAST_CHECKS: readonly ContrastCheck[] = [
  { id: "body", fg: "--color-foreground", bg: "--color-background", min: 4.5 },
  { id: "muted", fg: "--color-muted-foreground", bg: "--color-background", min: 4.5 },
  { id: "caption", fg: "--color-caption", bg: "--color-background", min: 3.0 },
  { id: "ink", fg: "--color-primary-ink", bg: "--color-background", min: 4.5 },
  { id: "bubble", fg: "--message-user-fg", bg: "--message-user-bg", min: 4.5 },
  { id: "onPrimary", fg: "--color-primary-foreground", bg: "--color-primary", min: 4.5 },
  { id: "okInk", fg: "--state-ok-ink", bg: "--color-background", min: 4.5 },
  { id: "warnInk", fg: "--state-warn-ink", bg: "--color-background", min: 4.5 },
  { id: "errInk", fg: "--state-err-ink", bg: "--color-background", min: 4.5 },
  { id: "onOk", fg: ON_FILL, bg: "--state-ok", min: 4.5 },
  { id: "onWarn", fg: ON_FILL, bg: "--state-warn", min: 4.5 },
  { id: "onErr", fg: ON_FILL, bg: "--state-err", min: 4.5 },
];

export type ContrastStatus = "pass" | "fail" | "unknown";

export interface ContrastResult {
  check: ContrastCheck;
  /** 对比度；判不了（变量缺、值认不出、底是背景图）是 null。 */
  ratio: number | null;
  status: ContrastStatus;
  /** 不达标时改哪个变量、改成什么。改不了 / 判不了是 null。 */
  suggestion: { token: string; value: string } | null;
}

export interface ContrastReport {
  results: ContrastResult[];
  failures: ContrastResult[];
}

/** 给建议值时留的余量：二分找到的正好压在阈值上，色值取整后可能差一点点。 */
const SUGGEST_MARGIN = 0.04;
/** 一对颜色在这个检查里的对比度；判不了返回 null。底半透明时先压到全局底色上算。 */
function ratioOf(vars: Record<string, string>, check: ContrastCheck): { ratio: number; fg: Rgba; bg: Rgba } | null {
  const rawBg = parseColor(vars[check.bg]);
  if (!rawBg) return null;
  let bg = rawBg;
  if (rawBg[3] < 1) {
    const page = parseColor(vars["--color-background"]);
    if (!page || page[3] < 1) return null;
    bg = compositeOver(rawBg, page);
  }
  const fg = check.fg === ON_FILL ? pickOn(bg) : parseColor(vars[check.fg]);
  if (!fg) return null;
  const fgSolid = fg[3] < 1 ? compositeOver(fg, bg) : fg;
  return { ratio: contrastRatio(fgSolid, bg), fg, bg };
}

/** 实心底那一侧：字只能是黑或白，所以调的是底——取离原明度最近、黑白二选一能达标的明度。 */
function fitFill(h: number, s: number, want: number): number[] {
  const out: number[] = [];
  for (let l = 0; l <= 100; l += 0.5) {
    const fill = hsl(h, s, l);
    if (contrastRatio(pickOn(fill), fill) >= want) out.push(l);
  }
  return out;
}

/**
 * 不达标时的建议：只调明度、不调色相饱和度，取离原值最近且达标的那一个。
 * 调的是文字那一侧；「实心底上的字」反过来调底（字只能是黑或白）——这一支按现在的阈值走不到
 * （纯黑纯白二选一最差也有 4.58），留着是防阈值往上调。
 * 色值最后要取整成十六进制，取整之后还得达标才算数。
 */
function suggest(check: ContrastCheck, fg: Rgba, bg: Rgba): { token: string; value: string } | null {
  const onFill = check.fg === ON_FILL;
  const target = onFill ? bg : fg;
  const [h, s, l] = rgbToHsl(target[0], target[1], target[2]);
  const want = check.min + SUGGEST_MARGIN;
  const passes = (color: Rgba) =>
    onFill ? contrastRatio(pickOn(color), color) >= want : contrastRatio(color, bg) >= want;
  // 往明度多要一格再找：找到的位置正好压在线上，色值取整后可能掉下去半格
  const lightnesses = onFill
    ? fitFill(h, s, want + SUGGEST_MARGIN)
    : [fitLightness(h, s, bg, want + SUGGEST_MARGIN, true), fitLightness(h, s, bg, want + SUGGEST_MARGIN, false)];
  const candidates = lightnesses
    .map((lightness) => hsl(h, s, lightness / 100))
    .map((color) => parseColor(rgbToHex(color[0], color[1], color[2])) as Rgba)
    .filter(passes);
  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) => Math.abs(rgbToHsl(a[0], a[1], a[2])[2] - l) - Math.abs(rgbToHsl(b[0], b[1], b[2])[2] - l),
  );
  const best = candidates[0];
  return { token: onFill ? check.bg : check.fg, value: rgbToHex(best[0], best[1], best[2]) };
}

/**
 * 查一张「变量 → 值」的表。表里缺的变量先从 base（基座的值）补；还缺就按「判不了」记，不算不达标。
 * 只提示不阻塞：调用方决定怎么给人看。
 */
export function evaluateContrast(
  vars: Record<string, string>,
  base: Record<string, string> = {},
): ContrastReport {
  const merged = { ...base, ...vars };
  const results = CONTRAST_CHECKS.map((check): ContrastResult => {
    const pair = ratioOf(merged, check);
    if (!pair) return { check, ratio: null, status: "unknown", suggestion: null };
    if (pair.ratio >= check.min) return { check, ratio: pair.ratio, status: "pass", suggestion: null };
    return { check, ratio: pair.ratio, status: "fail", suggestion: suggest(check, pair.fg, pair.bg) };
  });
  return { results, failures: results.filter((r) => r.status === "fail") };
}

/** 全扫描用：一张表里每一对的对比度；判不了的是 null。 */
export function contrastRatios(vars: Record<string, string>): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const check of CONTRAST_CHECKS) out[check.id] = ratioOf(vars, check)?.ratio ?? null;
  return out;
}

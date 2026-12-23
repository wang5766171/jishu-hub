/**
 * seed 派生器（需求1 D-2）——一个强调色派生整张映射表。
 *
 * 用户给的（seed）：明暗 + 一个强调色（+ 可选的底色染色）。程序派生的：契约里的全部变量。
 * 既然主题 = 一张「原料 → 语义」的映射表，映射表就可以由程序生成，不必让用户逐个挑颜色；
 * 派生出来的每个变量都来自同一张表，所以天然自洽——不会出现「气泡底色和文字色对比度不足」。
 *
 * 两条设计点：
 * - 强调色拆成两个角色。中间明度的强调色当实心按钮的底时黑字白字对比度都不够——单一变量同时承担
 *   「文字」和「实心底」在数学上无解。所以 `--color-primary`（fill）保留用户选的明度，上面的字在纯黑 /
 *   纯白里选对比度高的那个；`--color-primary-ink` 当直接落在底色上的强调文字，按需压暗或提亮到对底色 ≥ 4.5。
 *   两者色相相同、只差明度，看上去还是「同一个强调色」。
 * - 状态色的色相固定（成功 142° / 警告 38° / 错误 4°），不随强调色走——否则「成功绿」可能变成「成功紫」；
 *   只按明暗调明度，并且和强调色同一套 fill / ink 纪律。
 *
 * 纪律：派生器只能产出契约（contract.ts）里有的变量——出口处按契约过滤一遍，守卫在 derive.test.ts；
 * 派生结果在全部输入上过对比度门禁，守卫在 contrast.test.ts（全扫描）。
 *
 * 结果仍然写进普通的主题样式表、走同一条注入链（plugin-theme.tsx）——它就是一个普通主题插件。
 */
import { ALL_THEME_TOKENS, type ThemeToken } from "./contract";
import { contrastRatio, fitLightness, hsl, parseColor, pickOn, rgbToHex, rgbToHsl, type Rgba } from "./contrast";

export type ThemeMode = "dark" | "light";

export interface ThemeSeed {
  mode: ThemeMode;
  /** 强调色（任何认得出的 CSS 颜色，向导里给的是十六进制）。 */
  accent: string;
  /** 底色染色强度 0 ~ 1：0 是纯灰的底，1 是底色带足强调色的色相。不填按 0.5。 */
  tint?: number;
}

/** 强调色的饱和度上限：再高，压暗 / 提亮之后会脏。（主题编辑反推 seed 时也要知道它。） */
export const ACCENT_SATURATION_CAP = 0.78;
/** 按对比度找明度时留的余量：色值要取整，不留余量会压线。 */
const FIT_MARGIN = 0.02;
/** 认不出的强调色按中灰算（向导只会给合法的色值，这是兜底）。 */
const FALLBACK_ACCENT: Rgba = [138, 146, 155, 1];

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const hex = (color: Rgba) => rgbToHex(color[0], color[1], color[2]);
/** 派生表里写的是取整成十六进制的色值：比对比度也要用取整之后的颜色来比，否则压线的会差一点点。 */
const solid = (h: number, s: number, l: number): Rgba => parseColor(hex(hsl(h, s, l))) as Rgba;

/** 各角色的原始取值（未按契约过滤）。 */
function deriveRaw(seed: ThemeSeed): Record<string, string> {
  const isDark = seed.mode === "dark";
  const accent = parseColor(seed.accent) ?? FALLBACK_ACCENT;
  const tint = clamp(seed.tint ?? 0.5, 0, 1);

  // 底色的中性阶梯取强调色的色相：染色强度决定饱和度（暗色上限 14%，亮色上限 10%）
  const [accentHue, accentSaturation, accentLightness] = rgbToHsl(accent[0], accent[1], accent[2]);
  const hue = accentSaturation === 0 ? 0 : accentHue;
  const sat = tint * (isDark ? 0.14 : 0.1);
  const step = isDark ? { bg: 7, l1: 10, l3: 13, code: 9 } : { bg: 100, l1: 97.5, l3: 100, code: 96.5 };
  const neutral = (lightness: number) => hex(hsl(hue, sat, lightness / 100));
  const bg = solid(hue, sat, step.bg / 100);

  // fill：保留用户所选明度（用户要「就是这个颜色」），只做暗色下的下限提亮、亮色下的上限压暗
  const fillSat = Math.min(accentSaturation, ACCENT_SATURATION_CAP);
  const fillLightness = isDark ? Math.max(accentLightness, 0.52) : Math.min(accentLightness, 0.6);
  const fill = solid(accentHue, fillSat, fillLightness);
  // ink：fill 本身对底色够用就是它（看上去和 fill 是同一个颜色）；不够就按需压暗 / 提亮。
  // 搜到的明度取整之后要再核一遍，不够就再留一档
  const inkTarget = 4.5 + FIT_MARGIN;
  const atLightness = (l: number) => solid(accentHue, fillSat, l / 100);
  const ink = (() => {
    if (contrastRatio(fill, bg) >= inkTarget) return fill;
    const found = atLightness(fitLightness(accentHue, fillSat, bg, inkTarget, !isDark));
    return contrastRatio(found, bg) >= 4.5 ? found : atLightness(fitLightness(accentHue, fillSat, bg, inkTarget + FIT_MARGIN, !isDark));
  })();

  // 状态文字落在底色上，对这张表自己的底色 ≥ 4.5；不够就按需压暗 / 提亮
  const stateFill = (stateHue: number) => solid(stateHue, isDark ? 0.62 : 0.72, isDark ? 0.58 : 0.46);
  const stateInk = (stateHue: number) => {
    const s = isDark ? 0.7 : 0.8;
    const first = solid(stateHue, s, isDark ? 0.64 : 0.42);
    if (contrastRatio(first, bg) >= inkTarget) return first;
    const found = solid(stateHue, s, fitLightness(stateHue, s, bg, inkTarget, !isDark) / 100);
    return contrastRatio(found, bg) >= 4.5 ? found : solid(stateHue, s, fitLightness(stateHue, s, bg, inkTarget + FIT_MARGIN, !isDark) / 100);
  };

  return {
    "--color-background": hex(bg),
    "--color-layer-0": neutral(step.bg - 1.5),
    "--color-layer-1": neutral(step.l1),
    "--color-layer-2": neutral(step.l1 + (isDark ? 2.5 : -1)),
    "--color-layer-3": neutral(step.l3),
    "--color-layer-4": neutral(step.l3 + (isDark ? 2 : -1)),

    "--color-foreground": isDark ? "#f4f6f8" : neutral(8),
    "--color-muted-foreground": isDark ? neutral(66) : neutral(40),
    "--color-caption": isDark
      ? neutral(48)
      : neutral(fitLightness(hue, sat, bg, 3.0 + FIT_MARGIN, true)),

    "--border-l1": isDark ? "rgb(255 255 255 / 0.05)" : "rgb(10 11 13 / 0.04)",
    "--border-l2": isDark ? "rgb(255 255 255 / 0.08)" : "rgb(10 11 13 / 0.10)",
    "--border-l3": isDark ? "rgb(255 255 255 / 0.12)" : "rgb(10 11 13 / 0.14)",
    "--border-l4": isDark ? "rgb(255 255 255 / 0.18)" : "rgb(10 11 13 / 0.20)",
    // 整圈描边和输入框描边读的是这两个：取中性阶梯里比底色高一档的那一格
    "--color-border": neutral(isDark ? 22 : 88),
    "--color-input": neutral(isDark ? 22 : 88),

    "--interactive-bg-hover": isDark ? "rgb(255 255 255 / 0.07)" : "rgb(10 11 13 / 0.06)",
    "--interactive-bg-active": isDark ? "rgb(255 255 255 / 0.11)" : "rgb(10 11 13 / 0.10)",
    "--control-fill": isDark ? "rgb(255 255 255 / 0.06)" : "rgb(38 49 72 / 0.04)",
    "--control-fill-hover": isDark ? "rgb(255 255 255 / 0.09)" : "rgb(38 49 72 / 0.07)",

    "--color-primary": hex(fill),
    "--color-primary-ink": hex(ink),
    "--color-primary-foreground": hex(pickOn(fill)),
    "--color-ring": hex(fill),

    "--state-ok": hex(stateFill(142)),
    "--state-ok-ink": hex(stateInk(142)),
    "--state-warn": hex(stateFill(38)),
    "--state-warn-ink": hex(stateInk(38)),
    "--state-err": hex(stateFill(4)),
    "--state-err-ink": hex(stateInk(4)),

    // 用户气泡：暗色是同色相的深底，亮色是同色相的淡底
    "--message-user-bg": hex(hsl(accentHue, isDark ? 0.22 : 0.55, isDark ? 0.19 : 0.93)),
    "--message-user-fg": isDark ? "#ffffff" : neutral(10),
    "--message-assistant-bg": "transparent",
    "--message-thinking-bg": neutral(isDark ? step.l1 + 1 : step.l3 - 0.5),

    // 浮起的输入区与代码块：底色取同色相的低饱和阶梯，和底色拉开一档
    "--composer-fill": neutral(step.code),
    "--code-bg": neutral(step.code - 1.5),

    // 遮罩的颜色不随 seed 走：压暗用的中性黑和三个基座一致，深浅由应用的三档透明度调
    "--scrim": "#000000",
  };
}

/** seed → 整张映射表。键只有契约里有的变量（按契约的顺序）；值都能直接写进样式表。 */
export function deriveTheme(seed: ThemeSeed): Partial<Record<ThemeToken, string>> {
  const raw = deriveRaw(seed);
  const out: Partial<Record<ThemeToken, string>> = {};
  for (const token of ALL_THEME_TOKENS) {
    const value = raw[token];
    if (typeof value === "string") out[token] = value;
  }
  return out;
}

/** 把「只写改过的那几项」的手改表并进派生结果：没改的仍是派生值。 */
export function applyOverrides(
  derived: Partial<Record<ThemeToken, string>>,
  overrides: Partial<Record<ThemeToken, string>>,
): Partial<Record<ThemeToken, string>> {
  const out = { ...derived };
  for (const token of ALL_THEME_TOKENS) {
    const value = overrides[token];
    if (typeof value === "string" && value.trim()) out[token] = value.trim();
  }
  return out;
}

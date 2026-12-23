/**
 * 主题编辑的回填（v0.10.3 需求11）——「带着现值打开现在那个弹层」的数据层。
 *
 * 一份主题样式表（原始文本，资产记号不展开）怎么变回编辑草稿：
 * - 36 个契约变量的现值照读（parseThemeVars）；手改过样式表加的契约外变量单独记（extraVars），
 *   保存时原样带回主题块——编辑不悄悄丢东西；
 * - 背景图那几行解析回文件名 / 铺法 / 不透明度（向导保存时的同一格式反着读）；
 * - 主题块之后的那段是自定义 CSS，原样回来（剥掉保存时写的注释头）；
 * - seed 反推（01 核查 1）：强调色从 --color-primary 反推、染色从全局底色的饱和度反推、对齐滑杆的
 *   0.05 步进；然后现值 ≠ 派生值的记成「手改」（overrides），跟派生一致的跟随派生——这样编辑里
 *   只改强调色时派生层整张重算（预览跟着变）、单独改过的格子原样保留（验收 2）。
 *
 * 撞名检查（验收 9）也在这里：id 已在清单里就算撞，含「新建主题要盖掉午夜蓝」的那条路。
 */
import { ALL_THEME_TOKENS, topLevelBlocks, THEME_TOKEN_ALLOWLIST, THEME_BLOCK_SELECTOR, type ThemeToken } from "./contract";
import { parseColor, rgbToHex, rgbToHsl, hsl } from "./contrast";
import { ACCENT_SATURATION_CAP, deriveTheme, type ThemeMode } from "./derive";
import type { ThemeOverrides } from "./advanced-editor";
import { DEFAULT_SEED, type BgFit } from "./wizard-presets";

/** 从样式表原文读出的现值（背景行与自定义 CSS 是草稿之外的东西，分开拿）。 */
export interface ParsedThemeFile {
  /** 主题块里定义的全部变量（契约内 + 契约外，原文照抄）。 */
  vars: Record<string, string>;
  /** 契约外、主题块里另有的变量（手改样式表加的）：保存时原样带回，不悄悄丢。 */
  extraVars: Record<string, string>;
  /** `url(@file:NAME)` 里的文件名；没有背景图是 null。 */
  bgImageName: string | null;
  bgFit: BgFit;
  /** 0 ~ 1（那层黑罩的反数，向导保存的口径）。 */
  bgOpacity: number;
  /** 主题块之后的那段（保存时写的「自定义 CSS」那行注释头剥掉）。 */
  customCss: string;
}

const CUSTOM_CSS_MARK = "/* \u81ea\u5b9a\u4e49 CSS */";
/** 向导保存背景行时的同一形状（wizard-presets.backgroundLines）反着读。 */
const BG_IMAGE = /background-image:\s*linear-gradient\(rgba\(0,\s*0,\s*0,\s*([\d.]+)\),\s*rgba\(0,\s*0,\s*0,\s*[\d.]+\)\),\s*url\(@file:([^)]+)\)/;
const BG_SIZE = /background-size:\s*(cover|contain|repeat)/;

export function parseThemeFile(css: string): ParsedThemeFile {
  const blocks = topLevelBlocks(css);
  const themeBlock = blocks.find(({ selector }) => THEME_BLOCK_SELECTOR.test(selector));
  const vars: Record<string, string> = {};
  const extraVars: Record<string, string> = {};
  if (themeBlock) {
    for (const m of themeBlock.body.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+);/g)) {
      const name = m[1];
      const value = m[2].trim();
      if (THEME_TOKEN_ALLOWLIST.has(name)) vars[name] = value;
      else extraVars[name] = value;
    }
  }
  const body = themeBlock?.body ?? "";
  const bgImage = BG_IMAGE.exec(body);
  const fit = BG_SIZE.exec(body)?.[1] as BgFit | undefined;
  let customCss = css.replace(themeBlock?.text ?? "", "").trim();
  if (customCss.startsWith(CUSTOM_CSS_MARK)) customCss = customCss.slice(CUSTOM_CSS_MARK.length).trim();
  return {
    vars,
    extraVars,
    bgImageName: bgImage ? bgImage[2].trim() : null,
    bgFit: fit ?? "cover",
    // 那层罩越黑图越淡：不透明度 = 1 − 罩（保存时 veil = 1 − opacity 的反数）
    bgOpacity: bgImage ? Math.round((1 - Number.parseFloat(bgImage[1])) * 100) / 100 : 0.3,
    customCss,
  };
}

/**
 * 反推 seed（01 核查 1）：
 * - 强调色从 --color-primary 反推。派生时 fill 的饱和度被上限压过、明度被夹过：没顶到边的可以直接还原
 *   （向导建的主题都能）；顶到边的（强调色太艳 / 太暗）信息丢了，拿 fill 本身近似显示。
 * - 染色从全局底色反推。低明度下用公式算饱和度误差很大，改为沿派生器同一条路径搜：在滑杆的 0.05
 *   步进里找派生底色与现值相等的那一档，找不到取色距最近的。反推是近似，显示出来即够（反推值再动
 *   会重新派生，弹层里有提示）。
 */
export function seedFromVars(vars: Record<string, string>, mode: ThemeMode): { accent: string; tint: number } {
  const accentRaw = vars["--color-primary"] ?? "";
  let accent = DEFAULT_SEED.accent;
  const primary = parseColor(accentRaw);
  if (accentRaw && primary) {
    const [h, s, l] = rgbToHsl(primary[0], primary[1], primary[2]);
    const lCap = mode === "dark" ? 0.52 : 0.6;
    const restorable = s < ACCENT_SATURATION_CAP && (mode === "dark" ? l > lCap : l < lCap);
    accent = restorable ? rgbToHex(hsl(h, s, l)[0], hsl(h, s, l)[1], hsl(h, s, l)[2]) : accentRaw;
  }
  const bgRaw = vars["--color-background"] ?? "";
  const bg = bgRaw ? parseColor(bgRaw) : null;
  let tint = DEFAULT_SEED.tint ?? 0.5;
  if (bg) {
    // 底色在低明度下对染色不敏感（一串档位取整后是同一个色值）：对齐用整张表的色距和来搜，
    // 免得提前命中一个中高明度格子全都对不上的档位。
    let bestDist = Number.POSITIVE_INFINITY;
    for (let step = 0; step <= 20; step++) {
      const candidate = Math.round(step * 5) / 100;
      const derived = deriveTheme({ mode, accent, tint: candidate });
      let d = 0;
      for (const [token, value] of Object.entries(derived)) {
        const ref = token === "--color-background" ? bg : parseColor(vars[token] ?? "");
        const c = parseColor(value ?? "");
        if (!c || !ref) continue;
        d += (c[0] - ref[0]) ** 2 + (c[1] - ref[1]) ** 2 + (c[2] - ref[2]) ** 2;
      }
      if (d < bestDist) {
        bestDist = d;
        tint = candidate;
      }
    }
  }
  return { accent, tint };
}

/** 回填手改表：现值 ≠ 派生值的记「手改」，跟派生一致的跟随派生（编辑里换 seed 时它们才好重算）。 */
export function draftFromVars(
  vars: Record<string, string>,
  mode: ThemeMode,
): { accent: string; tint: number; overrides: ThemeOverrides } {
  const { accent, tint } = seedFromVars(vars, mode);
  const derived = deriveTheme({ mode, accent, tint });
  const overrides: ThemeOverrides = {};
  for (const token of ALL_THEME_TOKENS) {
    const value = vars[token];
    if (typeof value === "string" && value !== derived[token]) overrides[token] = value;
  }
  return { accent, tint, overrides };
}

/** 撞名检查：id 已在已装清单里就算撞（含「新建主题要盖掉午夜蓝」的那条路——它也在清单里）。 */
export function conflictsWith(existing: ReadonlyArray<string | { id: string }>, id: string): boolean {
  return existing.some((entry) => (typeof entry === "string" ? entry : entry.id) === id);
}

/** 编辑目标（外观页交给向导）：主题插件 id、显示名、基座。 */
export interface ThemeEditTarget {
  id: string;
  name: string;
  base: ThemeMode;
}

/** 复制模板（外观页把现值读好后交给向导）：名字带「副本」、基座、原主题的变量表与自定义 CSS。 */
export interface ThemeDuplicateSource {
  name: string;
  base: ThemeMode;
  vars: Record<string, string>;
  /** 复制带走自定义 CSS；背景图不带（代定 E(需求11)-1：图在原插件目录里，副本目录没有那个文件）。 */
  customCss?: string;
}

/** 契约变量类型的窄化别名（给向导的 extraVars 合并用）。 */
export type ThemeVars = Partial<Record<ThemeToken, string>>;

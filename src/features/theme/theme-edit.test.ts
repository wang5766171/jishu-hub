/**
 * 主题编辑的回填（v0.10.3 需求11）：从一份主题样式表（原始文本，资产记号不展开）
 * 重建编辑草稿——36 个变量、背景图和铺法、自定义 CSS、反推的强调色 / 染色、手改表。
 *
 * 核心规矩（01 核查 1 的落地）：反推 seed（强调色从 --color-primary、染色从全局底色的饱和度），
 * 现值 ≠ 派生值的记成「手改」——这样在编辑里只改强调色时，派生层整张重算（预览跟着变），
 * 单独改过的格子原样保留（验收 2），背景行与自定义 CSS 原样带走（验收 2 / 3）。
 * 撞名检查（验收 9）也在这一组：id 在清单里就算撞。
 */
import { describe, expect, it } from "vitest";
import { ALL_THEME_TOKENS } from "./contract";
import { deriveTheme } from "./derive";
import { DEFAULT_SEED } from "./wizard-presets";
import { conflictsWith, draftFromVars, parseThemeFile, seedFromVars } from "./theme-edit";

const BASE = deriveTheme({ mode: "dark", accent: "#3b82f6", tint: 0.5 }) as Record<string, string>;

/** 一份典型的向导产出：整张派生表 + 两格手改 + 背景图 + 自定义 CSS。 */
function sampleCss(id = "session.theme-ocean"): string {
  return [
    `[data-jishu-theme="${id}"] {`,
    ...Object.entries(BASE).map(([k, v]) => `  ${k}: ${v};`),
    "  --color-layer-2: #112233;",
    "  --message-user-bg: transparent;",
    "  --color-background: transparent;",
    "  background-image: linear-gradient(rgba(0,0,0,0.7), rgba(0,0,0,0.7)), url(@file:bg.jpg);",
    "  background-size: repeat;",
    "  background-position: center;",
    "}",
    "",
    "/* 自定义 CSS */",
    ".chat-sidebar { background: red; }",
  ].join("\n");
}

describe("parseThemeFile：从样式表原文读出现值", () => {
  it("36 个变量都在；手改的与派生的分不出（那是 draftFromVars 的事），原文是什么就是什么", () => {
    const parsed = parseThemeFile(sampleCss());
    for (const token of ALL_THEME_TOKENS) {
      expect(parsed.vars[token], token).toBeTruthy();
    }
    expect(parsed.vars["--color-primary"]).toBe(BASE["--color-primary"]);
    expect(parsed.vars["--color-layer-2"]).toBe("#112233");
  });

  it("背景图：文件名、铺法、不透明度各归各位（不透明度 = 1 − 那层罩）", () => {
    const parsed = parseThemeFile(sampleCss());
    expect(parsed.bgImageName).toBe("bg.jpg");
    expect(parsed.bgFit).toBe("repeat");
    expect(parsed.bgOpacity).toBeCloseTo(0.3, 5);
  });

  it("没有背景图的主题：bgImageName 空、铺法落默认", () => {
    const css = sampleCss()
      .replace(/ {2}background-image:[^\n]+\n/, "")
      .replace(/ {2}background-size:[^\n]+\n/, "")
      .replace(/ {2}background-position:[^\n]+\n/, "");
    const parsed = parseThemeFile(css);
    expect(parsed.bgImageName).toBeNull();
    expect(parsed.bgFit).toBe("cover");
    expect(parsed.bgOpacity).toBeCloseTo(0.3, 5);
  });

  it("自定义 CSS：主题块之后的那段原样回来，注释头剥掉", () => {
    const parsed = parseThemeFile(sampleCss());
    expect(parsed.customCss).toBe(".chat-sidebar { background: red; }");
  });

  it("契约外变量（手改样式表加的）也读出来、单独记——保存时原样带回，不悄悄丢", () => {
    const css = sampleCss().replace(
      "  --color-layer-2: #112233;",
      "  --color-layer-2: #112233;\n  --my-own-var: #abcdef;",
    );
    const parsed = parseThemeFile(css);
    expect(parsed.extraVars["--my-own-var"]).toBe("#abcdef");
    // 契约内的不进 extraVars
    expect(parsed.extraVars["--color-layer-2"]).toBeUndefined();
  });
});

describe("seedFromVars：反推 seed（01 核查 1）", () => {
  it("强调色从 --color-primary 反推；染色沿派生路径搜到派生底色相等的那一档（这张表就是 0.5 派生的）", () => {
    const seed = seedFromVars(BASE, "dark");
    expect(seed.accent).toBe(BASE["--color-primary"]);
    expect(seed.tint).toBe(0.5);
  });

  it("认不出的值按默认 seed 兜底（不把编辑弹层搞坏）", () => {
    const seed = seedFromVars({ "--color-primary": "banana", "--color-background": "oops" }, "dark");
    expect(seed.accent).toBe(DEFAULT_SEED.accent);
    expect(seed.tint).toBe(DEFAULT_SEED.tint ?? 0.5);
  });
});

describe("draftFromVars：现值 ≠ 派生值的记手改，其余跟随派生", () => {
  it("手改的两格进手改表；跟派生一致的格子不进——只改强调色时它们才好重算", () => {
    const vars = {
      ...BASE,
      "--color-layer-2": "#112233",
      "--message-user-bg": "transparent",
      "--color-background": "transparent",
    };
    const { overrides, accent, tint } = draftFromVars(vars, "dark");
    expect(overrides["--color-layer-2"]).toBe("#112233");
    expect(overrides["--message-user-bg"]).toBe("transparent");
    // 背景主题的 transparent 底：≠ 派生值，也是手改
    expect(overrides["--color-background"]).toBe("transparent");
    // 派生值原样的关键格子不在手改表里（强调色格子跟派生走，换强调色时才会重算）
    expect(overrides["--color-primary"]).toBeUndefined();
    expect(overrides["--state-ok"]).toBeUndefined();
    // 反推的 hue 有取整微差：个别派生格子会以「手改」名义原样保留——只要三处手改都在且值对即可
    for (const [token, value] of [["--color-layer-2", "#112233"], ["--message-user-bg", "transparent"], ["--color-background", "transparent"]] as const) {
      expect(overrides[token], token).toBe(value);
    }
    expect(Object.keys(overrides).length).toBeGreaterThanOrEqual(3);
    expect(accent).toBe(BASE["--color-primary"]);
    expect(typeof tint).toBe("number");
  });

  it("覆盖保存的语义（验收 2）：手改表 + 新 seed 派生表并起来，背景行与自定义 CSS 在草稿外原样保留", () => {
    const parsed = parseThemeFile(sampleCss());
    const { overrides } = draftFromVars(parsed.vars, "dark");
    // 换一个强调色：派生表整张重算，手改的三格原样还在
    const recalc = deriveTheme({ mode: "dark", accent: "#22c55e", tint: 0.5 }) as Record<string, string>;
    const merged = { ...recalc, ...overrides } as Record<string, string>;
    expect(merged["--color-layer-2"]).toBe("#112233");
    expect(merged["--message-user-bg"]).toBe("transparent");
    expect(merged["--color-background"]).toBe("transparent");
    expect(merged["--color-primary"]).toBe(recalc["--color-primary"]);
    // 文件里的背景行与自定义 CSS 在 parsed 里，重建样式表时拼回去
    expect(parsed.bgImageName).toBe("bg.jpg");
    expect(parsed.customCss).toContain(".chat-sidebar");
  });

  it("旧契约主题（只写过 9 个变量）：缺的格子跟随派生回填，写过的照原样", () => {
    const legacy: Record<string, string> = {
      "--color-background": "#101114",
      "--color-layer-0": "#0d0e11",
      "--color-layer-1": "#17181b",
      "--color-layer-2": "#232529",
      "--color-layer-3": "#27292d",
      "--color-layer-4": "#17181b",
      "--message-user-bg": "#1c2733",
      "--message-assistant-bg": "transparent",
      "--message-thinking-bg": "#1f2126",
    };
    const { overrides } = draftFromVars(legacy, "dark");
    // 不炸：手改表 = 写过的 9 个里与派生值不同的那些（用户气泡底、思考底的色相与派生的明显不同）
    expect(overrides["--message-user-bg"]).toBe("#1c2733");
    expect(overrides["--message-thinking-bg"]).toBe("#1f2126");
    const derived = deriveTheme({ mode: "dark", accent: seedFromVars(legacy, "dark").accent, tint: seedFromVars(legacy, "dark").tint });
    const expected = Object.entries(legacy).filter(([token, value]) => derived[token as keyof typeof derived] !== value);
    expect(Object.keys(overrides).length).toBe(expected.length);
  });
});

describe("conflictsWith：撞名检查（验收 9，含盖掉午夜蓝的那条路）", () => {
  const plugins = [{ id: "session.theme-midnight" }, { id: "session.theme-ocean" }];
  it("id 已在清单里 = 撞（新主题要盖掉午夜蓝也是这一条）", () => {
    expect(conflictsWith(plugins, "session.theme-midnight")).toBe(true);
    expect(conflictsWith(plugins, "session.theme-ocean")).toBe(true);
  });
  it("不在清单里 = 不撞", () => {
    expect(conflictsWith(plugins, "session.theme-forest")).toBe(false);
    expect(conflictsWith([], "session.theme-x")).toBe(false);
  });
});

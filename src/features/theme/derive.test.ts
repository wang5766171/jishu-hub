/**
 * 派生器的守卫（v0.10.1 需求1 D-2；03-实施计划「切片 C」）。
 *
 * - 一个 seed 派生出契约里的一整张表，键不会越出契约（「派生器只能产出契约里有的变量」不靠人记）。
 * - 两条设计点落到了取值上：强调色拆 fill / ink（fill 保留用户选的明度，ink 对底色够看）；
 *   状态色色相固定、只随明暗调明度。
 * - 派生结果是稳定的：同一个 seed 永远得到同一张表（样例钉在用例里，公式无意中动了会红）。
 * - 全部输入过对比度门禁的全扫描在 contrast.test.ts。
 */
import { describe, expect, it } from "vitest";
import { ALL_THEME_TOKENS, THEME_TOKEN_ALLOWLIST, isSafeThemeValue } from "./contract";
import { applyOverrides, deriveTheme, type ThemeSeed } from "./derive";
import { contrastRatio, parseColor, pickOn, rgbToHsl, type Rgba } from "./contrast";

const solid = (hex: string): Rgba => parseColor(hex) as Rgba;
const hslOf = (hex: string) => rgbToHsl(solid(hex)[0], solid(hex)[1], solid(hex)[2]);
const varsOf = (seed: ThemeSeed) => deriveTheme(seed) as Record<string, string>;

describe("派生器：产出的是契约里的一整张表", () => {
  it.each([
    ["dark", "#4a76e0", 0.5],
    ["light", "#c2410c", 0.15],
    ["dark", "#8a929b", 0],
    ["light", "#22c55e", 1],
  ] as const)("%s %s tint=%s", (mode, accent, tint) => {
    const vars = varsOf({ mode, accent, tint });
    for (const token of ALL_THEME_TOKENS) expect(vars[token], token).toBeTruthy();
    for (const [token, value] of Object.entries(vars)) {
      expect(THEME_TOKEN_ALLOWLIST.has(token), token).toBe(true);
      expect(isSafeThemeValue(value), `${token}: ${value}`).toBe(true);
      // 只写语义值，不引用原料层——原料层是 HDS 私有实现
      expect(value).not.toContain("--static-");
      expect(value).not.toContain("font-size");
    }
  });
});

describe("派生器：强调色拆 fill / ink", () => {
  it("fill 保留用户选的明度（亮色不超过 60%、暗色不低于 52%）；色相饱和度和用户给的一致", () => {
    const accent = "#3b82f6";
    const light = varsOf({ mode: "light", accent, tint: 0.5 });
    const dark = varsOf({ mode: "dark", accent, tint: 0.5 });
    const want = hslOf(accent);
    expect(hslOf(light["--color-primary"])[2]).toBeLessThanOrEqual(0.6);
    expect(hslOf(dark["--color-primary"])[2]).toBeGreaterThanOrEqual(0.52);
    expect(hslOf(dark["--color-primary"])[0]).toBeCloseTo(want[0], 0);
    // 中间明度的强调色：亮色下压暗到 60%，暗色下原样保留
    expect(hslOf(light["--color-primary"])[2]).toBeCloseTo(0.6, 2);
    expect(hslOf(dark["--color-primary"])[2]).toBeCloseTo(want[2], 2);
  });

  it("ink 对底色 ≥ 4.5；fill 本身够看时 ink 就是 fill（看上去是同一个颜色）", () => {
    const vars = varsOf({ mode: "dark", accent: "#e8a13a", tint: 0.3 });
    const bg = solid(vars["--color-background"]);
    expect(contrastRatio(solid(vars["--color-primary-ink"]), bg)).toBeGreaterThanOrEqual(4.5);
    expect(vars["--color-primary-ink"]).toBe(vars["--color-primary"]);
  });

  it("中间明度的强调色当文字不够看时，ink 被压暗 / 提亮而 fill 不动", () => {
    // #e05252：亮色下当文字只有 3.8 左右，ink 要压暗；fill 还是用户选的那个颜色
    const light = varsOf({ mode: "light", accent: "#e05252", tint: 0.5 });
    const bgL = solid(light["--color-background"]);
    expect(contrastRatio(solid(light["--color-primary"]), bgL)).toBeLessThan(4.5);
    expect(contrastRatio(solid(light["--color-primary-ink"]), bgL)).toBeGreaterThanOrEqual(4.5);
    expect(hslOf(light["--color-primary-ink"])[2]).toBeLessThan(hslOf(light["--color-primary"])[2]);
    // 暗色下的深红：ink 要提亮
    const dark = varsOf({ mode: "dark", accent: "#8a1c1c", tint: 0.5 });
    const bgD = solid(dark["--color-background"]);
    expect(contrastRatio(solid(dark["--color-primary-ink"]), bgD)).toBeGreaterThanOrEqual(4.5);
    expect(hslOf(dark["--color-primary-ink"])[2]).toBeGreaterThan(hslOf(dark["--color-primary"])[2]);
  });

  it("实心底上的字是纯黑或纯白，取对比度高的那个", () => {
    for (const accent of ["#22c55e", "#8a929b", "#1a1c20", "#f59e0b", "#e05252"]) {
      for (const mode of ["dark", "light"] as const) {
        const vars = varsOf({ mode, accent, tint: 0.5 });
        const on = vars["--color-primary-foreground"];
        expect(["#000000", "#ffffff"]).toContain(on);
        const ratio = contrastRatio(solid(on), solid(vars["--color-primary"]));
        expect(ratio, `${mode} ${accent}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("色环走一圈，fill 上的字都够看——黑白二选一的理论最坏点是 4.583", () => {
    let worst = Infinity;
    for (let h = 0; h < 360; h += 4) {
      for (const s of [20, 50, 78]) {
        for (const l of [20, 35, 50, 65, 80]) {
          for (const mode of ["dark", "light"] as const) {
            const vars = varsOf({ mode, accent: `hsl(${h} ${s}% ${l}%)`, tint: 1 });
            worst = Math.min(worst, contrastRatio(solid(vars["--color-primary-foreground"]), solid(vars["--color-primary"])));
          }
        }
      }
    }
    expect(worst).toBeGreaterThanOrEqual(4.5);
    expect(worst).toBeLessThanOrEqual(4.584);
  });
});

describe("派生器：底色阶梯与状态色", () => {
  it("不染色（tint = 0）时底色是纯灰；染满时底色带强调色的色相", () => {
    const gray = varsOf({ mode: "dark", accent: "#22c55e", tint: 0 });
    const tinted = varsOf({ mode: "dark", accent: "#22c55e", tint: 1 });
    const [r, g, b] = solid(gray["--color-background"]);
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(1);
    // 底色又暗又淡，取整成十六进制之后色相会偏一两度
    expect(Math.abs(hslOf(tinted["--color-background"])[0] - hslOf("#22c55e")[0])).toBeLessThan(5);
    expect(hslOf(tinted["--color-background"])[1]).toBeGreaterThan(0);
  });

  it("暗色比亮色暗；层级面一级比一级离底色远", () => {
    const light = varsOf({ mode: "light", accent: "#4a76e0", tint: 0.5 });
    const dark = varsOf({ mode: "dark", accent: "#4a76e0", tint: 0.5 });
    expect(hslOf(dark["--color-background"])[2]).toBeLessThan(0.1);
    expect(hslOf(light["--color-background"])[2]).toBeGreaterThan(0.9);
    // 暗色的侧栏比全局底色更低、面板比底色高；亮色反过来
    expect(hslOf(dark["--color-layer-0"])[2]).toBeLessThan(hslOf(dark["--color-background"])[2]);
    expect(hslOf(dark["--color-layer-1"])[2]).toBeGreaterThan(hslOf(dark["--color-background"])[2]);
    expect(hslOf(light["--color-layer-1"])[2]).toBeLessThan(hslOf(light["--color-background"])[2]);
  });

  it("状态色的色相固定（成功 142° / 警告 38° / 错误 4°），不随强调色走", () => {
    for (const accent of ["#22c55e", "#a855f7", "#4a76e0", "#e8a13a"]) {
      const vars = varsOf({ mode: "dark", accent, tint: 0.5 });
      expect(hslOf(vars["--state-ok"])[0]).toBeCloseTo(142, 0);
      expect(hslOf(vars["--state-warn"])[0]).toBeCloseTo(38, 0);
      expect(hslOf(vars["--state-err"])[0]).toBeCloseTo(4, 0);
    }
  });

  it("状态文字对底色 ≥ 4.5，状态实心底上的字也 ≥ 4.5", () => {
    for (const mode of ["dark", "light"] as const) {
      for (const tint of [0, 0.5, 1]) {
        const vars = varsOf({ mode, accent: "#3ecf80", tint });
        const bg = solid(vars["--color-background"]);
        for (const role of ["ok", "warn", "err"]) {
          expect(contrastRatio(solid(vars[`--state-${role}-ink`]), bg), `${mode} ${role}`).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(pickOn(solid(vars[`--state-${role}`])), solid(vars[`--state-${role}`])), `${mode} ${role} 底`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("认不出的强调色不崩，按中灰派生", () => {
    const vars = varsOf({ mode: "dark", accent: "not-a-color", tint: 0.5 });
    expect(vars["--color-primary"]).toBe(varsOf({ mode: "dark", accent: "#8a929b", tint: 0.5 })["--color-primary"]);
  });
});

describe("派生器：结果稳定", () => {
  it("午夜蓝（暗色 / #4a76e0 / 染色 0.5）派生出的表", () => {
    expect(deriveTheme({ mode: "dark", accent: "#4a76e0", tint: 0.5 })).toEqual({
      "--color-background": "#111113",
      "--color-layer-0": "#0d0e0f",
      "--color-layer-1": "#18191b",
      "--color-layer-2": "#1e1f22",
      "--color-layer-3": "#1f2023",
      "--color-layer-4": "#242529",
      "--color-foreground": "#f4f6f8",
      "--color-muted-foreground": "#a2a6ae",
      "--color-caption": "#727783",
      "--border-l1": "rgb(255 255 255 / 0.05)",
      "--border-l2": "rgb(255 255 255 / 0.08)",
      "--border-l3": "rgb(255 255 255 / 0.12)",
      "--border-l4": "rgb(255 255 255 / 0.18)",
      "--color-border": "#34363c",
      "--color-input": "#34363c",
      "--interactive-bg-hover": "rgb(255 255 255 / 0.07)",
      "--interactive-bg-active": "rgb(255 255 255 / 0.11)",
      "--control-fill": "rgb(255 255 255 / 0.06)",
      "--control-fill-hover": "rgb(255 255 255 / 0.09)",
      "--color-primary": "#4a76e0",
      "--color-primary-ink": "#4c77e0",
      "--color-primary-foreground": "#000000",
      "--color-ring": "#4a76e0",
      "--state-ok": "#51d682",
      "--state-ok-ink": "#63e392",
      "--state-warn": "#d6a651",
      "--state-warn-ink": "#e3b463",
      "--state-err": "#d65a51",
      "--state-err-ink": "#e36c63",
      "--message-user-bg": "#262c3b",
      "--message-user-fg": "#ffffff",
      "--message-assistant-bg": "transparent",
      "--message-thinking-bg": "#1a1b1e",
      "--composer-fill": "#151619",
      "--code-bg": "#121314",
      "--scrim": "#000000",
    });
  });

  it("同一个 seed 每次得到的表一样；不填染色强度按 0.5；越界的染色强度收回到 0 ~ 1", () => {
    const seed: ThemeSeed = { mode: "light", accent: "#4f46e5", tint: 0.3 };
    expect(deriveTheme(seed)).toEqual(deriveTheme({ ...seed }));
    expect(deriveTheme({ mode: "light", accent: "#4f46e5" })).toEqual(deriveTheme({ mode: "light", accent: "#4f46e5", tint: 0.5 }));
    expect(deriveTheme({ mode: "light", accent: "#4f46e5", tint: 9 })).toEqual(deriveTheme({ mode: "light", accent: "#4f46e5", tint: 1 }));
    expect(deriveTheme({ mode: "light", accent: "#4f46e5", tint: -3 })).toEqual(deriveTheme({ mode: "light", accent: "#4f46e5", tint: 0 }));
  });
});

describe("派生器：手改的并回去", () => {
  it("只覆盖写了的那几项，空的和契约外的键不生效", () => {
    const derived = deriveTheme({ mode: "dark", accent: "#4a76e0", tint: 0.5 });
    const merged = applyOverrides(derived, {
      "--color-primary": "#ff0000",
      "--message-user-bg": "   ",
      ...( { "--hack": "#000" } as Partial<Record<keyof typeof derived, string>>),
    });
    expect(merged["--color-primary"]).toBe("#ff0000");
    expect(merged["--message-user-bg"]).toBe(derived["--message-user-bg"]);
    expect("--hack" in merged).toBe(false);
    expect(merged["--state-ok"]).toBe(derived["--state-ok"]);
  });
});

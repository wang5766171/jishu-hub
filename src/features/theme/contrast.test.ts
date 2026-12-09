/**
 * 对比度门禁（v0.10.1 需求1 D-3；设计 §3.7.5「一份检查，三处使用」）。
 *
 * 这里是三处里的第一处——开发期全扫描：派生器在整张输入网格上派生，每一张表都过 12 对检查。
 * 派生路径「已经保证可读」却仍要留这道门：设计文档记过一个反例——实心底上的字从纯黑换成品牌近黑，
 * 只差一个色号，同一张网格就冒出 78 组不达标，肉眼完全看不出来，只有扫描抓得到。
 * （「换成近黑就红」在最后一组用例里复现了一遍，证明这道门不是空转。）
 *
 * 另两处（向导高级路径的标红与建议值、第三方主题的警示点）用的也是这里的 evaluateContrast。
 */
import { describe, expect, it } from "vitest";
import {
  CONTRAST_CHECKS,
  NAMED_COLOR_COUNT,
  ON_FILL,
  compositeOver,
  contrastRatio,
  contrastRatios,
  evaluateContrast,
  fitLightness,
  hsl,
  parseColor,
  pickOn,
  relativeLuminance,
  rgbToHex,
} from "./contrast";
import { deriveTheme } from "./derive";

const solid = (hex: string) => parseColor(hex) as [number, number, number, number];
const accentAt = (h: number, s: number, l: number) => {
  const color = hsl(h, s / 100, l / 100);
  return rgbToHex(color[0], color[1], color[2]);
};

describe("颜色数学", () => {
  it("同一个颜色的几种写法解析出来是同一个颜色", () => {
    const ref = relativeLuminance(solid("#ffffff"));
    for (const text of ["#fff", "#FFFFff", "#ffffffff", "rgb(255 255 255)", "rgb(255, 255, 255)", "rgba(255,255,255,1)", "hsl(0 0% 100%)", "hsl(120, 0%, 100%)", "hsl(360deg 0% 100% / 1)", "white"]) {
      expect(relativeLuminance(solid(text)), text).toBeCloseTo(ref, 10);
    }
    expect(solid("transparent")).toEqual([0, 0, 0, 0]);
    expect(solid("#00000080")[3]).toBeCloseTo(128 / 255, 5);
    expect(solid("rgb(10 11 13 / 0.04)")).toEqual([10, 11, 13, 0.04]);
    expect(solid("hsl(221 83% 53% / 50%)")[3]).toBeCloseTo(0.5, 5);
  });

  it("认不出的写法返回 null，不猜", () => {
    for (const bad of ["", "   ", "#12", "#12345", "rgb()", "rgb(1 2)", "rgb(a b c)", "hsl(1 2 3) x", "var(--x)", "var(--static-neutral-900)", "calc(1px + 2px)", "url(x)", "banana", "navy blue", "currentcolor"]) {
      expect(parseColor(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(parseColor(undefined)).toBeNull();
  });

  it("CSS 的命名色认全了（148 个）：以前只认 black / white，手填 navy 门禁就判不了", () => {
    expect(NAMED_COLOR_COUNT).toBe(148);
    expect(solid("navy")).toEqual([0, 0, 128, 1]);
    expect(solid("tomato")).toEqual([255, 99, 71, 1]);
    expect(solid("rebeccapurple")).toEqual([102, 51, 153, 1]);
    // 大小写、首尾空白都不影响
    expect(solid(" Navy ")).toEqual([0, 0, 128, 1]);
    // 原来就认的两个还在，transparent 不是颜色、单列
    expect(solid("black")).toEqual([0, 0, 0, 1]);
    expect(solid("white")).toEqual([255, 255, 255, 1]);
    expect(solid("transparent")).toEqual([0, 0, 0, 0]);
  });

  it("rgb() 的通道写百分比：按 0~255 折算（rgb(100% 100% 100%) 是纯白，不是 100 灰）", () => {
    const white = relativeLuminance(solid("#ffffff"));
    expect(relativeLuminance(solid("rgb(100% 100% 100%)"))).toBeCloseTo(white, 10);
    expect(relativeLuminance(solid("rgba(100%, 100%, 100%, 1)"))).toBeCloseTo(white, 10);
    expect(relativeLuminance(solid("rgb(0% 0% 0%)"))).toBeCloseTo(0, 10);
    expect(solid("rgb(100%, 0%, 0%)")).toEqual([255, 0, 0, 1]);
    expect(solid("rgb(50% 0% 100% / 50%)")).toEqual([127.5, 0, 255, 0.5]);
  });

  it("对比度：黑白是 21，同色是 1；半透明的底先压到全局底色上再算", () => {
    expect(contrastRatio(solid("#000000"), solid("#ffffff"))).toBeCloseTo(21, 5);
    expect(contrastRatio(solid("#123456"), solid("#123456"))).toBeCloseTo(1, 10);
    const tint = solid("rgb(47 128 237 / 0.12)");
    const overWhite = compositeOver(tint, solid("#ffffff"));
    expect(overWhite[3]).toBeCloseTo(1, 10);
    // 彩色配色下用户气泡的淡底：直接拿那个蓝算会以为偏暗，压到白底上才知道它很浅
    expect(contrastRatio(solid("#0a0b0d"), overWhite)).toBeGreaterThan(contrastRatio(solid("#0a0b0d"), tint));
    expect(contrastRatio(solid("#0a0b0d"), overWhite)).toBeGreaterThan(15);
  });

  it("实心底上的字：纯黑 / 纯白二选一，整条灰阶上最差也有 4.58", () => {
    let worst = Infinity;
    for (let l = 0; l <= 100; l++) {
      const fill = hsl(0, 0, l / 100);
      const on = pickOn(fill);
      expect([rgbToHex(on[0], on[1], on[2])]).toEqual([expect.stringMatching(/^#(000000|ffffff)$/)]);
      worst = Math.min(worst, contrastRatio(on, fill));
    }
    expect(worst).toBeGreaterThanOrEqual(4.58);
  });

  it("按对比度找明度：找到的位置确实达标（暗底只能往亮处找，亮底只能往暗处找）", () => {
    for (const [bgHex, darkeningWorks] of [["#111113", false], ["#ffffff", true], ["#0b1220", false], ["#faf5eb", true]] as const) {
      const bg = solid(bgHex);
      expect(fitLightness(220, 0.7, bg, 0.5, true), `${bgHex} 中间明度已经达标就返回 50`).toBe(50);
      if (contrastRatio(hsl(220, 0.7, 0.5), bg) < 4.5) {
        const found = fitLightness(220, 0.7, bg, 4.5, darkeningWorks);
        expect(contrastRatio(hsl(220, 0.7, found / 100), bg), bgHex).toBeGreaterThanOrEqual(4.5);
        if (darkeningWorks) expect(found).toBeLessThan(50);
        else expect(found).toBeGreaterThan(50);
      }
    }
  });
});

// 全色相 36 档 × 强调色明度 5 档 × 饱和 3 档 × 明暗 × 底色染色 3 档（设计 §3.7.1 的网格）
const hues = Array.from({ length: 36 }, (_, i) => i * 10);
const lightnesses = [20, 35, 50, 65, 80];
const saturations = [25, 55, 85];
const tints = [0, 0.5, 1];

describe("开发期全扫描：派生器在全部输入上过 12 对检查", () => {
  it("3240 组 × 12 对 = 38880 次判定：没有一对不达标，也没有一对判不了", () => {
    const failing: string[] = [];
    let unknown = 0;
    let judged = 0;
    let combos = 0;
    for (const mode of ["dark", "light"] as const) {
      for (const h of hues) {
        for (const l of lightnesses) {
          for (const s of saturations) {
            const accent = accentAt(h, s, l);
            for (const tint of tints) {
              combos++;
              const ratios = contrastRatios(deriveTheme({ mode, accent, tint }) as Record<string, string>);
              for (const check of CONTRAST_CHECKS) {
                const ratio = ratios[check.id];
                if (ratio === null) {
                  unknown++;
                  failing.push(`${check.id} 判不了：${mode} ${accent} tint=${tint}`);
                } else {
                  judged++;
                  if (ratio < check.min) failing.push(`${check.id} ${ratio.toFixed(3)} < ${check.min}：${mode} ${accent} tint=${tint}`);
                }
              }
            }
          }
        }
      }
    }
    expect(combos).toBe(3240);
    expect(judged).toBe(38880);
    expect(unknown).toBe(0);
    expect(failing.slice(0, 20)).toEqual([]);
  });

  it("全扫描每一对的最低值（数字进断言，和设计 §3.7.1 的表对账）", () => {
    const min: Record<string, number> = {};
    for (const mode of ["dark", "light"] as const) {
      for (const h of hues) {
        for (const l of lightnesses) {
          for (const s of saturations) {
            const accent = accentAt(h, s, l);
            for (const tint of tints) {
              const ratios = contrastRatios(deriveTheme({ mode, accent, tint }) as Record<string, string>);
              for (const check of CONTRAST_CHECKS) {
                min[check.id] = Math.min(min[check.id] ?? Infinity, ratios[check.id] ?? Infinity);
              }
            }
          }
        }
      }
    }
    // 设计 §3.7.1 的表：逐对和文档数字对账（文档的数字是两位小数，这里容 0.01）
    const documented: Record<string, number> = {
      body: 17.05,
      muted: 5.05,
      caption: 3.43,
      ink: 4.5,
      bubble: 11.42,
      onPrimary: 4.58,
      okInk: 4.5,
      warnInk: 4.52,
      errInk: 5.8,
      onOk: 9.68,
      onWarn: 7.28,
      onErr: 5.39,
    };
    expect(Object.keys(min).sort()).toEqual(Object.keys(documented).sort());
    for (const [id, value] of Object.entries(documented)) {
      expect(Math.abs(min[id] - value), `${id}：全扫描最低 ${min[id]}`).toBeLessThan(0.011);
    }
  });

  it("极端输入也过：纯黑、纯白、灰、最饱和的三原色，明暗各 51 档明度 × 3 档染色", () => {
    const failing: string[] = [];
    for (const mode of ["dark", "light"] as const) {
      for (const s of [0, 50, 100]) {
        for (const h of [0, 60, 120, 180, 240, 300]) {
          for (let l = 0; l <= 100; l += 2) {
            const accent = accentAt(h, s, l);
            for (const tint of tints) {
              const report = evaluateContrast(deriveTheme({ mode, accent, tint }) as Record<string, string>);
              for (const failure of report.failures) {
                failing.push(`${failure.check.id} ${String(failure.ratio)} ${mode} ${accent} tint=${tint}`);
              }
            }
          }
        }
      }
    }
    expect(failing.slice(0, 20)).toEqual([]);
  });

  it("12 对检查：前三对文字层级、中间三对强调色与气泡、后六对状态色", () => {
    expect(CONTRAST_CHECKS.map((c) => c.id)).toEqual([
      "body", "muted", "caption", "ink", "bubble", "onPrimary", "okInk", "warnInk", "errInk", "onOk", "onWarn", "onErr",
    ]);
    expect(CONTRAST_CHECKS.find((c) => c.id === "caption")?.min).toBe(3.0);
    expect(CONTRAST_CHECKS.filter((c) => c.fg === ON_FILL).map((c) => c.bg)).toEqual(["--state-ok", "--state-warn", "--state-err"]);
  });
});

describe("守卫自检：把实心底上的字换成品牌近黑，这道门会红", () => {
  it("同一张网格上冒出一批「差一点点不达标」的按钮（设计文档记的是 78 组）", () => {
    let nearBlackFails = 0;
    let pureBlackFails = 0;
    for (const mode of ["dark", "light"] as const) {
      for (const h of hues) {
        for (const l of lightnesses) {
          for (const s of saturations) {
            const vars = deriveTheme({ mode, accent: accentAt(h, s, l), tint: 0.5 }) as Record<string, string>;
            const fill = solid(vars["--color-primary"]);
            const near = [10, 11, 13, 1] as [number, number, number, number];
            const best = Math.max(contrastRatio(near, fill), contrastRatio(solid("#ffffff"), fill));
            if (best < 4.5) nearBlackFails++;
            if (contrastRatio(pickOn(fill), fill) < 4.5) pureBlackFails++;
          }
        }
      }
    }
    expect(pureBlackFails).toBe(0);
    expect(nearBlackFails).toBeGreaterThan(0);
  });
});

describe("evaluateContrast：高级路径与第三方主题用的那一份", () => {
  const good = deriveTheme({ mode: "dark", accent: "#4a76e0", tint: 0.5 }) as Record<string, string>;

  it("派生出来的表 12 对全过", () => {
    const report = evaluateContrast(good);
    expect(report.failures).toEqual([]);
    expect(report.results.map((r) => r.status)).toEqual(CONTRAST_CHECKS.map(() => "pass"));
  });

  it("手改坏了：那一对标红，并给出一个照着改就达标的建议值", () => {
    const vars = { ...good, "--color-muted-foreground": "#33363c", "--message-user-bg": "#f5f7f9", "--message-user-fg": "#f5f7f9" };
    const report = evaluateContrast(vars);
    expect(report.failures.map((f) => f.check.id).sort()).toEqual(["bubble", "muted"]);
    for (const failure of report.failures) {
      expect(failure.suggestion, failure.check.id).not.toBeNull();
      const fixed = { ...vars, [failure.suggestion!.token]: failure.suggestion!.value };
      expect(evaluateContrast(fixed).results.find((r) => r.check.id === failure.check.id)?.status, failure.check.id).toBe("pass");
      // 只动被建议的那一个变量，别的对不因此变红
      expect(evaluateContrast(fixed).failures.map((f) => f.check.id)).not.toContain(failure.check.id);
    }
    // 建议改的是文字那一侧
    expect(report.failures.find((f) => f.check.id === "muted")?.suggestion?.token).toBe("--color-muted-foreground");
    expect(report.failures.find((f) => f.check.id === "bubble")?.suggestion?.token).toBe("--message-user-fg");
  });

  it("实心底上的字：任何底色都够看，所以这一对不会红——底再难搭配，黑或白总有一个 ≥ 4.58", () => {
    for (const fill of ["#919191", "#767676", "#808080", "#6b6b6b", "#8c8c8c"]) {
      const vars = { ...good, "--state-ok": fill };
      expect(evaluateContrast(vars).results.find((r) => r.check.id === "onOk")?.status, fill).toBe("pass");
    }
  });

  it("缺的变量先从基座补；还缺按「判不了」记，不算不达标", () => {
    const partial = { "--color-background": "#0b1220", "--message-user-bg": "#1d4ed8" };
    expect(evaluateContrast(partial).results.every((r) => r.status === "unknown")).toBe(true);
    const base = { "--color-foreground": "#f5f7f9", "--color-muted-foreground": "#9da1aa", "--color-caption": "#9da1aa" };
    const merged = evaluateContrast(partial, base);
    expect(merged.results.find((r) => r.check.id === "body")?.status).toBe("pass");
    expect(merged.results.find((r) => r.check.id === "ink")?.status).toBe("unknown");
  });

  it("底是背景图（全局底色透明）时判不了：跟全局底色比的那几对按「判不了」记，不报警也不算通过", () => {
    const vars = { ...good, "--color-background": "transparent" };
    const report = evaluateContrast(vars);
    expect(report.failures).toEqual([]);
    for (const result of report.results) {
      // 气泡文字 / 气泡底、按钮字 / 按钮底、三对「状态底上的字」的底是不透明的，照样判得出
      const expectUnknown = result.check.bg === "--color-background";
      expect(result.status, result.check.id).toBe(expectUnknown ? "unknown" : "pass");
    }
    // 判不了的那几对单列在 unknowns 里，带着原因：是全局底色透明，不是哪个值写错了
    const againstPage = CONTRAST_CHECKS.filter((c) => c.bg === "--color-background").map((c) => c.id);
    expect(report.unknowns.map((r) => r.check.id)).toEqual(againstPage);
    for (const result of report.unknowns) {
      expect(result.unknown, result.check.id).toEqual({ token: "--color-background", value: "transparent", reason: "transparent" });
      expect(result.suggestion).toBeNull();
    }
  });

  it("手填认不出的颜色：相关的几对判不了，原因里写明是哪个变量的哪个值——不进不达标，但也绝不算通过", () => {
    const report = evaluateContrast({ ...good, "--color-background": "banana" });
    expect(report.failures).toEqual([]);
    expect(report.unknowns.map((r) => r.check.id).sort()).toEqual(
      ["body", "caption", "errInk", "ink", "muted", "okInk", "warnInk"].sort(),
    );
    for (const result of report.unknowns) {
      expect(result.unknown, result.check.id).toEqual({ token: "--color-background", value: "banana", reason: "unrecognized" });
    }
    // 通过的只剩底不透明的那几对
    expect(report.results.filter((r) => r.status === "pass").map((r) => r.check.id).sort()).toEqual(["bubble", "onErr", "onOk", "onPrimary", "onWarn"].sort());
    // 文字那一侧认不出同理
    const ink = evaluateContrast({ ...good, "--state-warn-ink": "var(--x)" });
    expect(ink.unknowns.map((r) => r.check.id)).toEqual(["warnInk"]);
    expect(ink.unknowns[0].unknown).toEqual({ token: "--state-warn-ink", value: "var(--x)", reason: "unrecognized" });
  });

  it("手填 navy 现在判得出：是一对实实在在的对比度（过或者不过），不再是「判不了」", () => {
    const navy = evaluateContrast({ ...good, "--color-background": "navy" });
    expect(navy.unknowns).toEqual([]);
    expect(navy.results.filter((r) => r.status === "unknown")).toEqual([]);
    const body = navy.results.find((r) => r.check.id === "body");
    expect(body?.ratio).toBeCloseTo(contrastRatio(solid(good["--color-foreground"]), solid("navy")), 10);
  });

  it("半透明的气泡底先压到全局底色上再算", () => {
    const vars = {
      ...good,
      "--color-background": "#ffffff",
      "--message-user-bg": "rgb(47 128 237 / 0.12)",
      "--message-user-fg": "#0a0b0d",
    };
    expect(evaluateContrast(vars).results.find((r) => r.check.id === "bubble")?.status).toBe("pass");
    expect(evaluateContrast({ ...vars, "--message-user-fg": "#ffffff" }).results.find((r) => r.check.id === "bubble")?.status).toBe("fail");
  });

  it("认不出的值按「判不了」记", () => {
    const report = evaluateContrast({ ...good, "--color-caption": "var(--x)" });
    expect(report.results.find((r) => r.check.id === "caption")?.status).toBe("unknown");
    expect(report.failures).toEqual([]);
  });
});


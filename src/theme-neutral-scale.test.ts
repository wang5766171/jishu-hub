/**
 * 蓝灰阶守卫（v0.10.1 需求1 D8 丙）。
 *
 * `src/index.css` 原料层的中性色是一列蓝灰阶 `--static-neutral-<档>`（带不透明度的写成 `<档>-a<不透明度%>`）：
 * 设计演示页的明度阶梯，加上按现在界面在用的地方补的 7 档。这里守三件事：
 *
 * 1. 名字只有这两种写法，档号是整数——映射表按档号挑颜色，名字乱了就没法挑。
 * 2. 档号越大越深：沿档号明度（CIELAB L*）严格递减，相邻两档至少差 1.4——不然两档看着是同一个颜色。
 * 3. 带不透明度的原料和同档的颜色是同一个颜色，只差不透明度；不透明度和名字里写的一致。
 *
 * 具体每一档取什么值、换阶前后在用的灰差多少，不在这里守：改值走 theme-tokens 的基线
 * （`src/theme-tokens.test.ts`），前后差多少用 `scripts/compare-theme-token-baselines.mjs` 逐令牌比。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PFX = "--static-neutral-";
const NAME = /^--static-neutral-(\d+)(?:-a(\d+))?$/;
/** 相邻两档明度差的下限：演示页里最密的两档（50 / 75）差 1.43。 */
const MIN_STEP = 1.4;

const css = readFileSync(join(__dirname, "index.css"), "utf8");

type Rgb = [number, number, number];

/** 颜色写法 → { rgb: 0~255, a: 0~1 }。只认原料层用到的三种写法（hex / rgb / hsl），别的不硬凑。 */
function parseColor(value: string): { rgb: Rgb; a: number } | null {
  const v = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{6})$/.exec(v);
  if (hex) return { rgb: [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as Rgb, a: 1 };
  const rgb = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+))?\s*\)$/.exec(v);
  if (rgb) return { rgb: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])], a: rgb[4] === undefined ? 1 : Number(rgb[4]) };
  const hsl = /^hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%(?:\s*\/\s*([\d.]+))?\s*\)$/.exec(v);
  if (hsl) {
    const h = Number(hsl[1]) / 360;
    const s = Number(hsl[2]) / 100;
    const l = Number(hsl[3]) / 100;
    const f = (n: number) => {
      const k = (n + h * 12) % 12;
      return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    };
    return { rgb: [f(0) * 255, f(8) * 255, f(4) * 255], a: hsl[4] === undefined ? 1 : Number(hsl[4]) };
  }
  return null;
}

/** CIELAB 的 L*（0 黑 ～ 100 白）。 */
function lightness([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const y = lin(r) * 0.2126726 + lin(g) * 0.7151522 + lin(b) * 0.072175;
  const f = (t: number) => (t > 0.008856 ? t ** (1 / 3) : 7.787 * t + 16 / 116);
  return 116 * f(y) - 16;
}

/** 原料层里定义着的中性色原料：{ 名字, 档号, 不透明度（名字里的）, 值, 解析出来的颜色 }。名字不合写法的解析不出来，单列。 */
function neutralRaws() {
  const defined = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--static-neutral-[\w-]+)\s*:\s*([^;]+);/g)];
  const ok: { name: string; step: number; alpha: number | null; value: string; color: { rgb: Rgb; a: number } }[] = [];
  const badNames: string[] = [];
  const unparsable: string[] = [];
  for (const [, name, value] of defined) {
    const m = NAME.exec(name);
    const color = parseColor(value);
    if (!m) badNames.push(name);
    if (!color) unparsable.push(`${name}: ${value.trim()}`);
    if (!m || !color) continue;
    ok.push({ name, step: Number(m[1]), alpha: m[2] === undefined ? null : Number(m[2]) / 100, value, color });
  }
  return { ok, badNames, unparsable };
}

describe("蓝灰阶（原料层的中性色）", () => {
  it("名字都是「档号」或「档号-a不透明度」，档号是整数；值都是认得的颜色写法", () => {
    const { badNames, unparsable } = neutralRaws();
    expect(badNames).toEqual([]);
    expect(unparsable).toEqual([]);
  });

  it("档号越大越深：沿档号明度严格递减，相邻两档至少差 1.4", () => {
    const { ok, badNames, unparsable } = neutralRaws();
    // 名字或值有不合规的，上一条已经报了；这里别拿半截清单去量，直接判红
    expect(badNames.concat(unparsable)).toEqual([]);
    const opaque = ok.filter((r) => r.alpha === null).sort((a, b) => a.step - b.step);
    expect(opaque.length).toBeGreaterThan(10);
    const problems: string[] = [];
    for (let i = 1; i < opaque.length; i++) {
      const prev = lightness(opaque[i - 1].color.rgb);
      const cur = lightness(opaque[i].color.rgb);
      const diff = prev - cur;
      if (diff < MIN_STEP) problems.push(`${opaque[i - 1].step} → ${opaque[i].step}：明度 ${prev.toFixed(2)} → ${cur.toFixed(2)}（差 ${diff.toFixed(2)}，应不低于 ${MIN_STEP}）`);
    }
    expect(problems).toEqual([]);
  });

  it("带不透明度的原料和同档的颜色是同一个颜色，只差不透明度；不透明度和名字里写的一致", () => {
    const { ok, badNames, unparsable } = neutralRaws();
    expect(badNames.concat(unparsable)).toEqual([]);
    const byStep = new Map(ok.filter((r) => r.alpha === null).map((r) => [r.step, r]));
    const problems: string[] = [];
    for (const r of ok.filter((x) => x.alpha !== null)) {
      const base = byStep.get(r.step);
      if (!base) {
        problems.push(`${r.name}：没有同档的 ${PFX}${r.step}`);
        continue;
      }
      if (r.color.rgb.join(",") !== base.color.rgb.join(",")) problems.push(`${r.name} 是 ${r.color.rgb.join(" ")}，同档的是 ${base.color.rgb.join(" ")}`);
      if (Math.abs(r.color.a - (r.alpha ?? 0)) > 0.005) problems.push(`${r.name} 的不透明度是 ${r.color.a}，名字里写的是 ${r.alpha}`);
    }
    expect(ok.some((x) => x.alpha !== null), "一个带不透明度的原料都没有——这一条空转了").toBe(true);
    expect(problems).toEqual([]);
  });
});

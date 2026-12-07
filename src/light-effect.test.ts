/**
 * 光效守卫（v0.10.1 需求1 A4-3；设计 §3.5.1「光效体系」）。
 *
 * 三类光效各有纪律，这里守其中能写成规则的三条，扫 `src/` 下非测试的 .tsx / .css：
 * 1. 立体三件套的柔光很淡：浅色只用 2%~5% 的黑，暗色只用 12%~30% 的黑；暗色下三档柔光都要有映射
 *    （暗色下分离感主要靠描边，阴影是拿来压住下层内容的，不能漏成浅色那档）。
 * 2. 接了令牌的消费方不再各写各的：输入区、工具卡、描边按钮用令牌，不用 Tailwind 默认的投影；
 *    输入区聚焦是叠光晕——描边不变色、不加白圈。
 * 3. 瞬态高光只在交互那一刻出现：光晕只许挂在聚焦 / 悬停变体上，按压高光只许挂在按压变体上。
 *    写在常驻的类名里，光效一旦常驻就失去「被注意到」的能力；光晕里的强调色也是稀缺资源。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const srcRoot = join(__dirname);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (["__stubs__", "__mocks__", "__fixtures__", "node_modules"].includes(entry)) continue;
      sourceFiles(full, out);
      continue;
    }
    if (/\.(tsx|ts|css)$/.test(entry) && !/\.(test|spec)\.(tsx|ts)$/.test(entry) && !/\.d\.ts$/.test(entry)) out.push(full);
  }
  return out;
}

const rel = (full: string) => relative(srcRoot, full).split(sep).join("/");
const files = sourceFiles(srcRoot).map((full) => ({ file: rel(full), text: readFileSync(full, "utf8") }));
const read = (file: string) => files.find((f) => f.file === file)?.text ?? "";
const css = read("index.css");

/** 某个块（`prelude {` 到下一行顶格的 `}`）里的一个声明。 */
function declIn(block: string, name: string): string | null {
  const m = block.match(new RegExp(`${name.replace(/[-]/g, "\\-")}:\\s*([^;]+);`));
  return m ? m[1].trim() : null;
}
/** 顶层块：从 `prelude {` 那一行起到下一行顶格的 `}`。 */
function block(prelude: RegExp): string {
  const m = css.match(prelude);
  if (!m) return "";
  const start = m.index! + m[0].length;
  const end = css.indexOf("\n}", start);
  return css.slice(start, end === -1 ? undefined : end);
}
// 令牌所在的那个 :root 块（含 --elevation-stroke 的那个）
const lightBlock = css.split(/\n(?=:root \{)/).find((part) => part.includes("--elevation-stroke:")) ?? "";
const darkBlock = block(/\[data-theme="dark"\] \{/);
/** 用到的黑罩不透明度（百分数）。 */
const blackVeils = (value: string | null) => [...(value ?? "").matchAll(/--static-veil-black-(\d+)/g)].map((m) => Number(m[1]));
/** 用到的强调色不透明度（百分数）。 */
const accentAlphas = (value: string | null) => [...(value ?? "").matchAll(/--static-accent-\d+-a(\d+)/g)].map((m) => Number(m[1]));
const within = (nums: number[], low: number, high: number) => nums.length > 0 && nums.every((n) => n >= low && n <= high);

/** 接了光效令牌的消费方：文件 → 认出那一行的片段、那一行里必须有的工具类（atLeast：这样的行至少有几行）。
 *  片段里不要写字号和强调色底——那两样另有守卫（src/ui-tokens.test.ts），它会扫到本文件。 */
const CONSUMERS: Array<{ file: string; anchor: string; mustHave: string[]; atLeast?: number }> = [
  {
    // v0.10.1 需求1 B2-3（紧凑工作台）：输入区的面是「抬起的面板」那一档——hairline 描边 + 很淡的投影，聚焦时叠光晕
    file: "components/sessions/chat-input.tsx",
    anchor: "rounded-xl bg-card shadow-panel",
    mustHave: ["shadow-panel", "focus-within:shadow-[var(--elevation-panel),var(--glow-focus)]", "transition-shadow"],
  },
  { file: "components/ui/button.tsx", anchor: "border border-l2 bg-background shadow-lift", mustHave: ["shadow-lift"] },
  {
    // v0.10.1 需求1 B1-5：能力中心的小钮（会话页一枚、看板一枚，同款）——浮在内容区上的小钮用最轻的柔光
    file: "features/session-kernel/plugins/mounts/session-panel-layer.tsx",
    anchor: "rounded-lg border border-l2 bg-background/90 shadow-lift backdrop-menu",
    mustHave: ["shadow-lift"],
  },
  {
    file: "features/command-center/components/right-sidebar.tsx",
    anchor: "rounded-lg border border-l2 bg-background/90 shadow-lift backdrop-menu",
    mustHave: ["shadow-lift"],
  },
  // 工具卡（ToolCallCard / ToolGroup / 回合组的「已工作」）原先在这里登记 shadow-lift；v0.10.1 需求1 B2-4
  // 按紧凑工作台改成「hairline 描边、不铺投影」，登记撤掉，下面另有一条守着它们不许再把投影加回来。
];
/** Tailwind 默认的投影档位（接了令牌的行里不许再出现）。 */
const DEFAULT_SHADOW = /\bshadow-(?:xs|sm|md|lg|xl|2xl)\b/;

/** 一个类名片段里挂着的变体（`focus-within:md:shadow-[…]` → ["focus-within", "md"]）。 */
function variantsOf(token: string, utility: string): string[] {
  const at = token.indexOf(utility);
  return at <= 0 ? [] : token.slice(0, at).split(":").filter(Boolean);
}
/** 一行源码里，含某个片段（比如 var(--glow-focus)）的类名片段各自挂着哪些变体。 */
function variantsAround(line: string, needle: string): string[][] {
  const out: string[][] = [];
  for (const piece of line.split(/[\s"'`]+/)) {
    if (!piece.includes(needle)) continue;
    const utility = piece.includes("shadow-") ? "shadow-" : "before:";
    out.push(variantsOf(piece, utility));
  }
  return out;
}
const FOCUS_OR_HOVER = ["focus-within", "focus", "hover", "group-hover", "group-focus", "group-focus-within"];
const PRESS = ["active", "group-active"];

describe("光效守卫（v0.10.1 需求1 A4-3）", () => {
  it("立体三件套：描边画进投影；浅色柔光只用 2%~5% 的黑", () => {
    const stroke = declIn(lightBlock, "--elevation-stroke");
    expect(stroke).toContain("var(--hairline-width)");
    expect(stroke).toContain("var(--border-l3)");
    expect(declIn(lightBlock, "--elevation-panel")).toBe("var(--elevation-stroke), var(--elevation-light)");
    for (const name of ["--elevation-light", "--elevation-prominent", "--elevation-soft"]) {
      const value = declIn(lightBlock, name);
      expect(value, `${name} 浅色下要有`).not.toBeNull();
      expect(within(blackVeils(value), 2, 5), `${name} 浅色：${value}`).toBe(true);
    }
    expect(declIn(lightBlock, "--elevation-prominent")).toContain("var(--elevation-stroke)");
    expect(declIn(lightBlock, "--elevation-soft")).toContain("var(--elevation-stroke)");
  });

  it("暗色下三档柔光都有映射，用 12%~30% 的黑压住下层内容", () => {
    for (const name of ["--elevation-light", "--elevation-prominent", "--elevation-soft"]) {
      const value = declIn(darkBlock, name);
      expect(value, `${name} 暗色下要有映射`).not.toBeNull();
      expect(within(blackVeils(value), 12, 30), `${name} 暗色：${value}`).toBe(true);
    }
    expect(declIn(darkBlock, "--elevation-prominent")).toContain("var(--elevation-stroke)");
    expect(declIn(darkBlock, "--elevation-soft")).toContain("var(--elevation-stroke)");
  });

  it("光晕很淡：聚焦那圈 ≤ 12%、外晕 ≤ 10%，悬停 ≤ 6%；暗色用亮一档的强调蓝", () => {
    for (const [label, blockText] of [["浅色", lightBlock], ["暗色", darkBlock]] as const) {
      const focus = declIn(blockText, "--glow-focus") ?? "";
      const alphas = accentAlphas(focus);
      expect(alphas, `${label} --glow-focus`).toHaveLength(2);
      expect(alphas[0]).toBeLessThanOrEqual(12);
      expect(alphas[1]).toBeLessThanOrEqual(10);
      expect(within(accentAlphas(declIn(blockText, "--glow-hover")), 1, 6), `${label} --glow-hover`).toBe(true);
    }
    expect(declIn(darkBlock, "--glow-focus")).toContain("--static-accent-598");
    expect(declIn(lightBlock, "--glow-focus")).toContain("--static-accent-530");
  });

  it("接了令牌的消费方不再各写各的；输入区聚焦是叠光晕，不换描边、不加白圈", () => {
    for (const { file, anchor, mustHave, atLeast = 1 } of CONSUMERS) {
      const lines = read(file).split(/\r?\n/).filter((l) => l.includes(anchor));
      expect(lines.length, `${file} 里含「${anchor}」的行`).toBeGreaterThanOrEqual(atLeast);
      for (const line of lines) {
        for (const cls of mustHave) expect(line.includes(cls), `${file}：${anchor} 这一行要有 ${cls}`).toBe(true);
        expect(DEFAULT_SHADOW.test(line), `${file}：这一行不许再写默认投影`).toBe(false);
      }
    }
    const composerLine = read("components/sessions/chat-input.tsx").split(/\r?\n/).find((l) => l.includes("rounded-xl bg-card shadow-panel")) ?? "";
    expect(/focus-within:(?:ring|border)/.test(composerLine), "聚焦不许换描边颜色或加白圈").toBe(false);
    expect(composerLine).toContain("var(--glow-focus)");
    expect(read("components/ui/button.tsx")).not.toMatch(/\bshadow-xs\b/);
  });

  it("光晕只挂在聚焦 / 悬停变体上，按压高光只挂在按压变体上", () => {
    const glowOnState: string[] = [];
    const pressOnActive: string[] = [];
    for (const { file, text } of files) {
      if (!file.endsWith(".tsx")) continue;
      text.split(/\r?\n/).forEach((line, index) => {
        if (line.trim().startsWith("//")) return;
        const where = `${file}:${index + 1}`;
        for (const needle of ["var(--glow-focus)", "var(--glow-hover)"]) {
          for (const variants of variantsAround(line, needle)) {
            if (!variants.some((v) => FOCUS_OR_HOVER.includes(v))) glowOnState.push(`${where}  ${needle}`);
          }
        }
        for (const variants of variantsAround(line, "var(--glow-press)")) {
          if (!variants.some((v) => PRESS.includes(v))) pressOnActive.push(`${where}  var(--glow-press)`);
        }
      });
    }
    expect(glowOnState).toEqual([]);
    expect(pressOnActive).toEqual([]);
  });

  it("守卫自检：认得出变体、描边和默认投影，不是空转", () => {
    const line = 'className="bg-card shadow-soft focus-within:shadow-[var(--elevation-soft),var(--glow-focus)] hover:shadow-[var(--glow-hover)]"';
    expect(variantsAround(line, "var(--glow-focus)")).toEqual([["focus-within"]]);
    expect(variantsAround(line, "var(--glow-hover)")).toEqual([["hover"]]);
    const bad = 'className={cn("shadow-soft", on && "sm:shadow-[var(--glow-focus)]", "md:hover:shadow-[var(--glow-press)]")}';
    expect(variantsAround(bad, "var(--glow-focus)")).toEqual([["sm"]]); // 只有断点，不算状态
    expect(variantsAround(bad, "var(--glow-press)")).toEqual([["md", "hover"]]); // 悬停不是按压
    expect(DEFAULT_SHADOW.test('className="rounded-2xl bg-card shadow-sm"')).toBe(true);
    expect(DEFAULT_SHADOW.test('className="rounded-2xl bg-card shadow-soft shadow-lift"')).toBe(false);
    expect(blackVeils("0 3px 8px var(--static-veil-black-3), 0 0 16px var(--static-veil-black-2)")).toEqual([3, 2]);
    expect(blackVeils("0 3px 8px var(--static-veil-black-30), 0 0 16px var(--static-veil-black-20)")).toEqual([30, 20]);
    expect(accentAlphas("0 0 0 3px var(--static-accent-530-a12), 0 0 20px var(--static-accent-530-a10)")).toEqual([12, 10]);
  });
});

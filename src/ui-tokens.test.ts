/**
 * 界面令牌的使用纪律（v0.10.1 需求1 A1-4；测试清单 B01-CU-1 的「字面色」一半）。
 *
 * 样式表里的令牌分了层、描边与悬停态归了档以后，组件里不许再出现旧的散写法。
 * 这里守四件事：
 *
 * 1. 旧写法不回潮——`border-border/60` 这种带透明度的描边、`hover:bg-accent` 这类悬停底色、
 *    类名里的字面色，命中 0。
 * 2. 「选中 / 展开 / 当前项」一律 `bg-active`；还直接写 `bg-accent` 的只有下面登记过的
 *    几处中性填充，登记了却已经不用了的条目也要删掉（否则报错提醒）。
 * 3. 同一个元素上不把整圈 `border` 和另一个整圈宽度类混着写（hairline 规则会压掉后者）。
 *    整圈 + 单边宽度类（`border border-b-0`）不受此限——hairline 规则对这种元素整个让路。
 * 4. hairline 规则编译后确实排在 Tailwind 自己的 `.border { border-width: 1px }` 后面、
 *    特异性没被抬高；`hover:` 确实包在 `(hover: hover)` 里；描边 / 交互态的工具类
 *    直接指向令牌本身（主题在子树上改写也能生效）。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));
const THIS_FILE = "ui-tokens.test.ts";

function sourceFiles(dir: string = SRC, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(name) && name !== THIS_FILE) out.push(full);
  }
  return out;
}

const rel = (file: string) => relative(SRC, file).replace(/\\/g, "/");

function sourceLines(): { file: string; no: number; text: string }[] {
  const out: { file: string; no: number; text: string }[] = [];
  for (const file of sourceFiles()) {
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((text, i) => out.push({ file, no: i + 1, text }));
  }
  return out;
}

const LINES = sourceLines();
const where = (l: { file: string; no: number; text: string }) => `${rel(l.file)}:${l.no}  ${l.text.trim().slice(0, 100)}`;

const FORBIDDEN: { name: string; whatToDo: string; re: RegExp }[] = [
  {
    name: "带透明度的描边 border-border/N",
    whatToDo: "按语义换成 border-l1..l4",
    re: /(?<![\w-])((?:[a-z-]+:)*)border-border\/\d/,
  },
  {
    name: "带透明度的分隔线 divide-border/N",
    whatToDo: "换成 divide-l1",
    re: /(?<![\w-])((?:[a-z-]+:)*)divide-border\/\d/,
  },
  {
    name: "悬停底色 hover:bg-accent（含透明度、含 dark: 前缀）",
    whatToDo: "换成 hover:bg-hover",
    re: /(?<![\w-])((?:[a-z-]+:)*hover:)bg-accent(?![\w-])/,
  },
  {
    name: "悬停底色 hover:bg-muted（含透明度）",
    whatToDo: "换成 hover:bg-hover",
    re: /(?<![\w-])((?:[a-z-]+:)*hover:)bg-muted(?![\w-])/,
  },
];

const COLOR_LITERAL = /#[0-9a-f]{3,8}\b|hsla?\(|rgba?\(/;
const ARBITRARY_COLOR_CLASS =
  /(?<![\w-])((?:[a-z-]+:)*)(bg|text|border|from|to|via|outline|fill|stroke|ring|divide|caret|decoration)-\[([^\]"`\s]*)\]/g;

/** 还允许直接写 bg-accent 的地方——都是中性填充，不是「选中」：
 *  智能体切换面板顶部的色块、侧栏计数徽标底、骨架屏底色、带主色描边的档位开关片、回合组的淡底。 */
const STATIC_ACCENT_OK = [
  "agents/AgentSwitcher.tsx",
  "components/sidebar/workspace-sidebar.tsx",
  "components/ui/skeleton.tsx",
  "features/command-center/components/tier-selector.tsx",
  "features/session-kernel/shell/turn-group-view.tsx",
];

/** 一行里的各个字符串字面量（"…" 与 `…`，只看同一行内的）。 */
function stringLiterals(line: string): string[] {
  return line.match(/"[^"]*"|`[^`]*`/g) ?? [];
}

/** 不带变体前缀的整圈宽度类：border / border-2 / border-[3px]。带前缀的（file:border-0、
 *  hover:border-2）要么作用在别的元素上，要么特异性更高压得过 hairline 规则，不算冲突。 */
const WHOLE_WIDTH = /(?<![\w:-])(border|border-\d+|border-\[[^\]]+\])(?![\w-])/g;

const require = createRequire(import.meta.url);

/** 用仓库里这份 Tailwind 编译 index.css，得到这些类名实际生成的 CSS（未压缩、带嵌套）。 */
async function compileIndex(candidates: string[]): Promise<string> {
  const twRoot = dirname(require.resolve("tailwindcss/package.json"));
  const { compile } = await import("tailwindcss");
  const compiler = await compile(readFileSync(join(SRC, "index.css"), "utf8"), {
    base: SRC,
    async loadStylesheet(id, base) {
      const file = id.startsWith(".") ? join(base, id) : join(twRoot, "index.css");
      return { path: file, base: dirname(file), content: readFileSync(file, "utf8") };
    },
    async loadModule() {
      throw new Error("index.css 不依赖 JS 模块");
    },
  });
  return compiler.build(candidates);
}

/** 以 selectorStart 开头的那条规则全文（花括号配对为止，嵌套的变体块也在里面）。 */
function ruleOf(css: string, selectorStart: string): string {
  const at = css.indexOf(selectorStart);
  if (at < 0) return "";
  let depth = 0;
  for (let i = css.indexOf("{", at); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(at, i + 1);
  }
  return css.slice(at);
}

describe("界面令牌的使用纪律（src/ 下的类名）", () => {
  it.each(FORBIDDEN)("不再出现：$name", ({ name, whatToDo, re }) => {
    const offenders = LINES.filter((l) => re.test(l.text)).map(where);
    expect(offenders, `${name} → ${whatToDo}`).toEqual([]);
  });

  it("类名里不写字面色（#hex / hsl() / rgb()）", () => {
    const offenders: string[] = [];
    for (const { file, no, text } of LINES) {
      for (const m of text.matchAll(ARBITRARY_COLOR_CLASS)) {
        if (COLOR_LITERAL.test(m[3])) offenders.push(`${rel(file)}:${no}  ${m[0]}`);
      }
    }
    expect(offenders, "颜色只能来自令牌；要新颜色先在 index.css 的原料层加一个").toEqual([]);
  });

  it("选中 / 展开 / 当前项用 bg-active，直接写 bg-accent 的只有登记过的中性填充", () => {
    const seen = new Map(STATIC_ACCENT_OK.map((f) => [f, 0]));
    const offenders: string[] = [];
    for (const l of LINES) {
      const hits = (l.text.match(/(?<![\w-])((?:[a-z-]+:)*)bg-accent(?![\w-])/g) ?? []).length;
      if (!hits) continue;
      const fileRel = rel(l.file);
      if (seen.has(fileRel)) seen.set(fileRel, (seen.get(fileRel) ?? 0) + hits);
      else offenders.push(where(l));
    }
    expect(offenders, "选中态换 bg-active；确实是中性填充就登记到 STATIC_ACCENT_OK").toEqual([]);
    const stale = [...seen].filter(([, n]) => n === 0).map(([f]) => f);
    expect(stale, "这些登记项已经不用 bg-accent 了，从 STATIC_ACCENT_OK 里删掉").toEqual([]);
  });

  it("同一个字符串里不出现两个整圈宽度类（hairline 规则会压掉后面的 border-2 这类）", () => {
    const offenders: string[] = [];
    for (const l of LINES) {
      for (const literal of stringLiterals(l.text)) {
        // 模板串里 ${…} 的内容看不到，不判断
        if (literal.includes("${")) continue;
        const whole = [...literal.matchAll(WHOLE_WIDTH)].map((m) => m[1]);
        if (whole.length >= 2) offenders.push(`${rel(l.file)}:${l.no}  ${literal.slice(0, 110)}`);
      }
    }
    expect(offenders, "只留一个整圈宽度类；要让某个边变粗 / 消失，用单边宽度类（border-b-2 / border-b-0）").toEqual([]);
  });
});

describe("hairline 与描边 / 交互态工具类（编译 index.css 后核对）", () => {
  const css = compileIndex([
    "border",
    "border-t",
    "border-2",
    "border-dashed",
    "border-b",
    "last:border-b-0",
    "border-l2",
    "bg-hover",
    "hover:bg-hover",
    "bg-active",
  ]);

  it("hairline 规则排在 Tailwind 自己的 .border 之后，特异性停在 (0,1,0)", async () => {
    const out = await css;
    const core = out.indexOf("\n  .border {");
    const ours = out.indexOf(".border:where(");
    expect(core, "没找到 Tailwind 的 .border 规则").toBeGreaterThan(-1);
    expect(ours, "没找到 index.css 里的 hairline 规则").toBeGreaterThan(core);
    expect(ruleOf(out, ".border:where(")).toContain("border-width: var(--hairline-width)");
    expect(ruleOf(out, ".border-t:where(")).toContain("border-top-width: var(--hairline-width)");
    // :where() 不能被改成 :not()——否则特异性变成 (0,2,0)，会压掉 last:border-b-0 这类带变体的宽度类
    expect(out).not.toMatch(/\n\s*\.border(-[trblxy])?:not\(/);
    // 带变体的宽度类仍然赢：它的选择器带 :last-child，特异性 (0,2,0) 高于 hairline 规则的 (0,1,0)
    const last = ruleOf(out, ".last\\:border-b-0");
    expect(last).toContain("&:last-child");
    expect(last).toContain("border-bottom-width: 0px");
    // 整圈 border 的规则要让开「同一元素上另有单边宽度类」的情况
    expect(ruleOf(out, ".border:where(")).toContain('[class*="border-b-0"]');
  });

  it("虚线不参与 hairline；border-2 仍是 2px", async () => {
    const out = await css;
    expect(ruleOf(out, ".border-dashed")).toContain("border-style: dashed");
    expect(ruleOf(out, "\n  .border-2 {")).toContain("border-width: 2px");
    expect(ruleOf(out, ".border:where(")).toContain(".border-dashed");
  });

  it("hover: 包在 (hover: hover) 里（触屏不粘悬停）", async () => {
    const out = await css;
    const rule = ruleOf(out, ".hover\\:bg-hover");
    expect(rule, "没生成 hover:bg-hover").not.toBe("");
    expect(rule).toContain("@media (hover: hover)");
    expect(rule).toContain("background-color: var(--interactive-bg-hover)");
  });

  it("描边 / 交互态的工具类直接指向令牌本身", async () => {
    const out = await css;
    expect(ruleOf(out, "\n  .border-l2 {")).toContain("border-color: var(--border-l2)");
    expect(ruleOf(out, "\n  .bg-hover {")).toContain("background-color: var(--interactive-bg-hover)");
    expect(ruleOf(out, "\n  .bg-active {")).toContain("background-color: var(--interactive-bg-active)");
  });
});

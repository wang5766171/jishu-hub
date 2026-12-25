/**
 * 界面令牌的使用纪律（v0.10.1 需求1 A1-4 / A1-3；测试清单 B01-CU-1）。
 *
 * 样式表里的令牌分了层、描边与悬停态归了档、字号有了下限以后，组件里不许再出现旧的散写法。
 * 这里守五件事：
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
 * 5. 字号不小于下限（`--font-size-caption`）：类名里不写更小的 `text-[Npx]`、内联 fontSize
 *    也不写更小的数；任意值字号只出现在登记过的地方；类名里引用的变量都真实存在。
 * 6. 几何 / 字号 / 单边 hairline 的接入（文件末尾那一组）：控件高度的工具类指向令牌、令牌乘密度；
 *    「跟着正文缩放但不小于下限」的两档小字；单边 hairline 规则让开同一边的显式宽度类。
 * 7. 错误文字读契约的错误墨色（评审修复 E219）：src/ 下的源码（测试文件除外）不再出现 Tailwind 的
 *    `text-destructive`，一律写 `text-(--state-err-ink)`。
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

const INDEX_CSS = readFileSync(join(SRC, "index.css"), "utf8");
/** 字号下限（index.css：--font-size-caption），单位 px。 */
const CAPTION_PX = Number.parseFloat(/--font-size-caption:\s*([\d.]+)px/.exec(INDEX_CSS)?.[1] ?? "");

/** 任意值字号：text-[11px]、text-[0.95em]……（变体前缀照常允许）。只认「数字 + 单位」——
 *  text-[var(--icon-action)] 这种是文字颜色，不算字号。 */
const ARBITRARY_SIZE = /(?<![\w-])((?:[a-z-]+:)*)text-\[(\d+(?:\.\d+)?(?:px|rem|em|pt|%))\](?![\w-])/g;

/** 还允许写任意值字号的地方，以及允许写成什么。登记的是「文件 → 允许的写法」：
 *  - 工具卡与输入区脚注里的 em 相对字号：跟着正文字号缩放，是另一条通道。低于下限的三档
 *    （0.73 / 0.78em）在需求1 B2-4 刷消息区时换成了 text-2xs，这里只剩不低于下限的；
 *  - 12 / 13px：不低于下限，换成 text-xs / text-sm 会连带行高一起变，等对应的面重刷时处理；
 *  - 新对话欢迎语的大字：字号阶里还没有对应的一档。 */
const ARBITRARY_SIZE_OK: Record<string, string[]> = {
  "components/observability/tool-call-card/ToolCallCard.tsx": ["0.82em", "0.92em", "1em", "0.95em", "0.9em"],
  "components/observability/tool-call-card/ToolGroup.tsx": ["1em", "0.95em", "0.82em"],
  "components/observability/tool-call-card/bodies/FileEditBody.tsx": ["0.95em"],
  "components/observability/tool-call-card/bodies/OtherBody.tsx": ["0.95em", "0.85em"],
  "components/observability/tool-call-card/bodies/SearchBody.tsx": ["0.95em"],
  "components/observability/tool-call-card/bodies/ShellExecBody.tsx": ["0.95em", "0.85em"],
  "components/sessions/composer-context-footer.tsx": ["0.92em"],
  "components/sessions/conversation-content.tsx": ["12px"],
  // v0.10.1 需求1 B2-7：新对话欢迎语的大字（2rem）从 chat-page.tsx 原样搬进了空态的品牌区组件
  "components/sessions/start-composer-brand.tsx": ["2rem"],
  "components/sessions/turn-rail.tsx": ["13px"],
  "features/memory/session-pinned-page.tsx": ["13px"],
  "features/session-kernel/plugins/mounts/menu-page-host.tsx": ["13px"],
  "pages/plugin-create-entry.tsx": ["13px"],
  "pages/plugin-market.tsx": ["13px"],
  // v0.10.1 需求1 B4-2：开发日志中心卡、插件卡、扩展包卡从 plugins-page.tsx 拆到了 plugins-page/ 目录（那几处 13px 原样搬过去的）
  "pages/plugins-page/dev-log-card.tsx": ["13px"],
  "pages/plugins-page/plugin-card.tsx": ["13px"],
  "pages/plugins-page/ext-cards.tsx": ["13px"],
};

/** 内联样式里的数字字号（React 里数字就是 px）。 */
const INLINE_FONT_SIZE = /fontSize"?\s*:\s*["']?(\d+(?:\.\d+)?)(?:px)?["']?(?![\w.])/g;

/** 类名任意值里引用的变量：-[var(--name)]。 */
const CLASS_VAR_REF = /-\[var\((--[A-Za-z0-9_-]+)(?:,[^\]]*)?\)\]/g;
/** 类名简写里引用的变量：-(--name)（Tailwind v4 的 bg-(--token) 这一种，等价 -[var(--token)]）。 */
const CLASS_VAR_SHORTHAND = /(?<![\w-])[a-z]+-\((--[A-Za-z0-9_-]+)\)/g;

/** 不在 index.css 里、由第三方组件或运行时脚本写进去的变量。 */
const RUNTIME_CSS_VARS: Record<string, string> = {
  "--radix-popover-trigger-width": "Radix 浮层组件在运行时写到触发器上",
  "--radix-popover-content-transform-origin": "Radix 弹层组件在运行时写到内容上（定位原点）",
  "--radix-tooltip-content-transform-origin": "Radix 提示组件在运行时写到内容上（定位原点）",
  "--jishu-panel-dock-left": "会话面板停靠时由脚本写入（session-panel-layer.tsx）",
  "--jishu-panel-dock-right": "会话面板停靠时由脚本写入（session-panel-layer.tsx）",
  "--classic-scrollbar-w": "启动时量出来写在根元素上（经典滚动条占多宽，lib/scroll-metrics.ts）",
};

/** 还允许直接写 bg-accent 的地方——都是中性填充，不是「选中」：
 *  智能体切换面板顶部的色块、侧栏计数徽标底、骨架屏底色、带主色描边的档位开关片。
 *  （回合组「文件改动」卡的淡底原先是 bg-accent/20，需求1 B2-4 换成了 bg-fill。） */
const STATIC_ACCENT_OK = [
  "agents/AgentSwitcher.tsx",
  "features/session-kernel/plugins/builtin/reading-skeleton.tsx",
  "components/sidebar/workspace-sidebar.tsx",
  "components/ui/skeleton.tsx",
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

  // 评审修复 E219：错误文字原来写 Tailwind 的 text-destructive（读 --color-destructive）——那个颜色不在主题
  // 契约里，三套内置配色下它对底色 / 面板的对比度 3.14–3.99，都过不了 4.5 的门禁；契约的错误墨色
  // --state-err-ink 三套都过。错误文字一律写 text-(--state-err-ink)（带透明度的 text-(--state-err-ink)/80）。
  // 颜色读哪个变量在 jsdom 里量不出来，只能守源码文本；测试文件不扫——它们断言的就是类名本身。
  // 只守文字色：bg- / border- / ring- / fill- 的 destructive 与 text-destructive-foreground 不在列。
  it("错误文字读契约的错误墨色：不再出现 text-destructive（写 text-(--state-err-ink)）", () => {
    const offenders = LINES.filter(
      (l) => !/\.test\.[jt]sx?$/.test(rel(l.file)) && /(?<![\w-])text-destructive(?![\w-])/.test(l.text),
    ).map(where);
    expect(offenders, "换成 text-(--state-err-ink)（带透明度的写 text-(--state-err-ink)/80）").toEqual([]);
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

  it("字号不小于下限：类名里没有 text-[Npx] N 小于下限，内联 fontSize 也没有更小的数", () => {
    expect(CAPTION_PX, "index.css 里没找到 --font-size-caption").toBeGreaterThanOrEqual(11);
    const offenders: string[] = [];
    for (const l of LINES) {
      for (const m of l.text.matchAll(ARBITRARY_SIZE)) {
        const px = /^(\d+(?:\.\d+)?)px$/.exec(m[2]);
        if (px && Number.parseFloat(px[1]) < CAPTION_PX) offenders.push(`${rel(l.file)}:${l.no}  ${m[0]}`);
      }
      for (const m of l.text.matchAll(INLINE_FONT_SIZE)) {
        if (Number.parseFloat(m[1]) < CAPTION_PX) offenders.push(`${rel(l.file)}:${l.no}  ${m[0]}`);
      }
    }
    expect(offenders, `小于 ${CAPTION_PX}px 的字换成 text-2xs（= --font-size-caption）`).toEqual([]);
  });

  it("任意值字号（text-[…]）只出现在登记过的地方，写法与登记的一致", () => {
    const seen = new Map(Object.keys(ARBITRARY_SIZE_OK).map((f) => [f, 0]));
    const offenders: string[] = [];
    for (const l of LINES) {
      for (const m of l.text.matchAll(ARBITRARY_SIZE)) {
        const fileRel = rel(l.file);
        const allowed = ARBITRARY_SIZE_OK[fileRel];
        if (allowed?.includes(m[2])) seen.set(fileRel, (seen.get(fileRel) ?? 0) + 1);
        else offenders.push(`${fileRel}:${l.no}  ${m[1]}text-[${m[2]}]`);
      }
    }
    expect(offenders, "字号走字号阶：下限这一档是 text-2xs，其余用 text-xs / text-sm …；确实要留就登记到 ARBITRARY_SIZE_OK").toEqual([]);
    const stale = [...seen].filter(([, n]) => n === 0).map(([f]) => f);
    expect(stale, "这些登记项已经不用任意值字号了，从 ARBITRARY_SIZE_OK 里删掉").toEqual([]);
  });

  it("类名的任意值里引用的变量都真实存在（-[var(--x)] 和 -(--x) 两种写法；index.css 里有定义，或是登记过的运行时变量）", () => {
    const offenders: string[] = [];
    for (const l of LINES) {
      for (const re of [CLASS_VAR_REF, CLASS_VAR_SHORTHAND]) {
        for (const m of l.text.matchAll(re)) {
          const name = String(m[1]);
          const defined = new RegExp(`^\\s*${name}\\s*:`, "m").test(INDEX_CSS);
          if (!defined && !(name in RUNTIME_CSS_VARS)) offenders.push(`${rel(l.file)}:${l.no}  ${m[0]}`);
        }
      }
    }
    expect(offenders, "变量名写错了就取不到值、整条声明失效（例如 --primary 应为 --color-primary）").toEqual([]);
    const unused = Object.keys(RUNTIME_CSS_VARS).filter(
      (name) => !LINES.some((l) => l.text.includes(`var(${name}`) || l.text.includes(`(${name})`)),
    );
    expect(unused, "这些运行时变量已经没有地方引用了，从 RUNTIME_CSS_VARS 里删掉").toEqual([]);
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
    "text-2xs",
    "text-caption",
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

  it("text-2xs 只定字号、直接指向下限令牌，不定行高", async () => {
    const out = await css;
    const rule = ruleOf(out, "\n  .text-2xs {");
    expect(rule, "没生成 text-2xs").not.toBe("");
    expect(rule).toContain("font-size: var(--font-size-caption)");
    // 带上行高会把原来写 text-[11px] 的地方的版式顶动
    expect(rule).not.toContain("line-height");
    // text-* 先查颜色再查字号：--color-caption 占着 text-caption 这个名字，不能再拿它当字号类
    expect(ruleOf(out, "\n  .text-caption {")).toContain("color: var(--color-caption)");
  });
});

describe("遮罩三档的工具类（编译 index.css 后核对）", () => {
  const css = compileIndex(["bg-(--scrim-soft)", "bg-(--scrim-standard)", "bg-(--scrim-heavy)"]);

  it("bg-(--scrim-*) 直接指向遮罩令牌本身——根上换了 --scrim，遮罩就跟着变", async () => {
    const out = await css;
    for (const tier of ["soft", "standard", "heavy"]) {
      const rule = ruleOf(out, `.bg-\\(--scrim-${tier}\\) {`);
      expect(rule, `没生成 bg-(--scrim-${tier})`).not.toBe("");
      expect(rule).toContain(`background-color: var(--scrim-${tier})`);
    }
  });
});

describe("几何 / 字号 / 单边 hairline 的接入（编译 index.css 后核对）", () => {
  const css = compileIndex([
    "h-(--control-h-lg)",
    "h-(--control-h-xs)",
    "size-(--control-h-xl)",
    "text-badge",
    "text-tool-caption",
    "border-t",
    "border-r",
    "border-b",
    "border-l",
    "border-x",
    "border-y",
    "border-b-2",
  ]);
  const SIDES = ["t", "r", "b", "l", "x", "y"] as const;

  // 评审 P2-9：控件三档高度和密度是这一版落地的，基础 Button / Input 却还写着 Tailwind 的 h-9 / h-8，密度对它们不生效。
  it("控件高度的工具类直接指向令牌本身；令牌值乘密度——密度三档对基础控件生效", async () => {
    const out = await css;
    expect(ruleOf(out, ".h-\\(--control-h-lg\\) {")).toContain("height: var(--control-h-lg)");
    expect(ruleOf(out, ".h-\\(--control-h-xs\\) {")).toContain("height: var(--control-h-xs)");
    expect(ruleOf(out, ".size-\\(--control-h-xl\\) {")).toContain("height: var(--control-h-xl)");
    expect(ruleOf(out, ".size-\\(--control-h-xl\\) {")).toContain("width: var(--control-h-xl)");
    for (const [name, px] of [["sm", 28], ["md", 32], ["lg", 36], ["xs", 24], ["xl", 40]] as const) {
      expect(INDEX_CSS, `--control-h-${name}`).toMatch(new RegExp(`--control-h-${name}:\\s*calc\\(${px}px \\* var\\(--density\\)\\);`));
    }
  });

  // 评审 P2-11：工具卡里的状态徽标 /「执行结果」小标题两档，E56 定的是「B2 一起收」，不是改成不缩放。
  it("跟着正文缩放、但不小于下限的两档小字：工具类指向令牌，令牌是 max(下限, 相对字号)", async () => {
    const out = await css;
    expect(ruleOf(out, "\n  .text-badge {")).toContain("font-size: var(--font-size-badge)");
    expect(ruleOf(out, "\n  .text-tool-caption {")).toContain("font-size: var(--font-size-tool-caption)");
    expect(INDEX_CSS).toMatch(/--font-size-badge:\s*max\(var\(--font-size-caption\), 0\.73em\);/);
    expect(INDEX_CSS).toMatch(/--font-size-tool-caption:\s*max\(var\(--font-size-caption\), 0\.78em\);/);
  });

  // 评审 P2-16：单边规则原来只让开 `-0` 和虚线 / 点线。同一个元素上写 `border-b border-b-2` 时，排在后面的
  // hairline 规则（同特异性）会把 2px 压成细线。编译出来核对过确实是这个次序，所以单边规则也要让开显式宽度类。
  it("单边 hairline 规则让开同一边的显式宽度类（border-b + border-b-2 时 2px 不被压成细线）", async () => {
    const out = await css;
    // 前提：hairline 规则排在 Tailwind 自己的宽度类后面、特异性相同——不让开就会赢
    expect(out.indexOf(".border-b:where(")).toBeGreaterThan(out.indexOf("\n  .border-b-2 {"));
    expect(out.indexOf(".border-b:where(")).toBeGreaterThan(out.indexOf("\n  .border-b {"));
    for (const side of SIDES) {
      const rule = ruleOf(out, `.border-${side}:where(`);
      expect(rule, `.border-${side}`).not.toBe("");
      expect(rule, `.border-${side}`).toContain(`[class*="border-${side}-2"]`);
      expect(rule, `.border-${side}`).toContain(`[class*="border-${side}-4"]`);
      expect(rule, `.border-${side}`).toContain(`[class*="border-${side}-8"]`);
      expect(rule, `.border-${side}`).toContain(`[class*="border-${side}-["]`);
    }
  });
});

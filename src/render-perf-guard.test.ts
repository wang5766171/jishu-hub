/**
 * 渲染护栏（v0.10.1 需求1 A4；验收标准第 10 条；设计 §3.9.3 第 3 步「回归护栏」）。
 *
 * 四条，扫 `src/` 下非测试的 .tsx / .ts / .css：
 * 1. `will-change` 不许常驻——每个常驻的合成层都占显存。只在动画确实发生时才该有，所以默认一处都不许有；
 *    确有需要的在 WILL_CHANGE_OK 里按「文件 + 写法」登记并写明理由。
 * 2. 毛玻璃不许写死类名（`backdrop-blur`、`backdrop-blur-sm`、`backdrop-blur-[…]`）——全走一个令牌
 *    （工具类 `backdrop-menu` → `--menu-backdrop`），且只有浮层材质可用；遮罩不模糊（遮罩的职责是压暗）。
 * 3. 动效里不许动 `filter`（transition / animation / Tailwind 的 transition-[…]、animate-[…] 里带 filter）。
 *    模糊 + 动画是掉帧的来源（设计 §3.9 基准：两个 blur(60px) 光斑加漂浮动画，8 轮全部掉帧）。
 * 4. `content-visibility: auto` 是硬约束：消息行那一处声明不许被随手去掉（长会话打开时的白屏时间主要由它决定）。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const srcRoot = join(__dirname);

/** 确实需要常驻 will-change 的：键是相对 `src/` 的路径，值是登记的写法（须原样出现）和理由。 */
const WILL_CHANGE_OK: Record<string, Array<{ code: string; reason: string }>> = {
  "index.css": [
    {
      code: "will-change: transform;",
      reason: "氛围光的两个光斑：开着时它们逐帧位移，各占一个合成层；这层只在开关开着时才渲染，关着就没有这个元素",
    },
  ],
};

/** 唯一允许出现 backdrop-filter 的地方：样式表里令牌的定义和那个工具类。 */
const BACKDROP_CSS_OK = "index.css";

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
const codeLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), no: index + 1 }))
    // 注释行不算（/* … */、// …、* … */）
    .filter(({ line }) => line !== "" && !/^(\/\/|\/\*|\*)/.test(line));

/** 一行里写死的毛玻璃类名。 */
export function backdropLiteralOn(line: string): boolean {
  return /(?<![\w-])backdrop-blur(-[a-z0-9]+)?(-\[[^\]]*\])?(?![\w-])/.test(line);
}

/** 一行里写着 will-change：CSS 写法（`will-change: transform`）、Tailwind 工具类（`will-change-transform`）、
 *  任意值（`[will-change:transform]`）都算；`will-changer`、`--will-change-x`、`my-will-change` 这种别的名字不算。 */
export function hasWillChange(line: string): boolean {
  if (/(?<![\w-])will-change(?![\w-])/.test(line)) return true;
  return /(?<![\w-])will-change-(?:auto|scroll|contents|transform)(?![\w-])/.test(line);
}

/** 一行动效里带着 filter。 */
export function filterInMotion(line: string): boolean {
  // CSS 的 transition / animation 值里出现了 filter（transition: filter 300ms = 给 filter 做过渡）
  if (/(?:^|[;{\s])(?:transition|animation)\s*:[^;]*\bfilter\b/.test(line)) return true;
  // Tailwind 任意值：transition-[filter,…]、animate-[x_{filter:…}]、hover:transition-[…filter…]
  if (/(?:^|[\s"'`])(?:[a-z-]+:)*transition-(?:all|colors|opacity|shadow|transform|-?\[)[^\s"'`]*filter/.test(line)) return true;
  if (/(?:[a-z-]+:)*animate-\[[^\]]*filter/.test(line)) return true;
  return false;
}

describe("渲染护栏（v0.10.1 需求1 A4）", () => {
  it("src/ 下的源码确实被扫到了", () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files.some((f) => f.file === "index.css")).toBe(true);
  });

  it("will-change 不常驻（登记过的除外）", () => {
    const hits: string[] = [];
    for (const { file, text } of files) {
      for (const { line, no } of codeLines(text)) {
        if (!hasWillChange(line)) continue;
        const allowed = (WILL_CHANGE_OK[file] ?? []).some((entry) => entry.code.trim() === line);
        if (!allowed) hits.push(`${file}:${no}  ${line.slice(0, 80)}`);
      }
    }
    expect(hits).toEqual([]);
    const stale: string[] = [];
    for (const [file, entries] of Object.entries(WILL_CHANGE_OK)) {
      const text = files.find((f) => f.file === file)?.text ?? "";
      for (const entry of entries) {
        if (!text.includes(entry.code)) stale.push(`${file}：${entry.code}`);
        if (entry.reason.trim().length < 10) stale.push(`${file}：${entry.code}（理由太短）`);
      }
    }
    expect(stale, "WILL_CHANGE_OK 里登记了却不再命中的条目").toEqual([]);
  });

  it("毛玻璃不写死类名；backdrop-filter 只出现在样式表的令牌和工具类里", () => {
    const literals: string[] = [];
    const cssUses: string[] = [];
    for (const { file, text } of files) {
      for (const { line, no } of codeLines(text)) {
        if (backdropLiteralOn(line)) literals.push(`${file}:${no}  ${line.slice(0, 80)}`);
        if (/(?:-webkit-)?backdrop-filter\s*:/.test(line) && file !== BACKDROP_CSS_OK) cssUses.push(`${file}:${no}  ${line.slice(0, 80)}`);
      }
    }
    expect(literals, "写死的 backdrop-blur 类名（改用 backdrop-menu）").toEqual([]);
    expect(cssUses, "backdrop-filter 只许在 index.css 里定义一次").toEqual([]);
    const css = files.find((f) => f.file === BACKDROP_CSS_OK)?.text ?? "";
    expect(css).toMatch(/--menu-backdrop\s*:/);
    expect(codeLines(css).filter(({ line }) => /backdrop-filter\s*:\s*var\(--menu-backdrop\)/.test(line)).length).toBeGreaterThan(0);
    expect(codeLines(css).filter(({ line }) => /backdrop-filter\s*:/.test(line)).length, "样式表里 backdrop-filter 的定义处数").toBeLessThanOrEqual(2);
  });

  it("动效里没有 filter", () => {
    const hits: string[] = [];
    for (const { file, text } of files) {
      for (const { line, no } of codeLines(text)) {
        if (filterInMotion(line)) hits.push(`${file}:${no}  ${line.slice(0, 80)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("content-visibility: auto 是硬约束：消息行那一处声明还在", () => {
    const view = files.find((f) => f.file === "pages/chat-page.tsx" || f.file === "components/sessions/message-view.tsx");
    expect(view, "找不到消息行所在的文件").toBeDefined();
    expect(view?.text).toMatch(/contentVisibility:\s*"auto"/);
    expect(view?.text).toMatch(/containIntrinsicSize:/);
  });

  it("守卫自检：每种写法都认得，不是空转", () => {
    const blurBad = [
      'className="bg-popover/95 backdrop-blur"',
      'className="bg-popover/95 backdrop-blur-sm shadow-lg"',
      'className="fixed inset-0 backdrop-blur-[2px]"',
      '"a backdrop-blur-md b"',
    ];
    for (const line of blurBad) expect(backdropLiteralOn(line), line).toBe(true);
    // 带连字符前缀的别的名字、saturate 类的不算；注释行在扫描前就被滤掉了，不归这个函数管
    const blurGood = ['className="bg-popover/95 backdrop-menu"', 'className="backdrop-saturate-150"', 'const x = "my-backdrop-blur-helper"'];
    for (const line of blurGood) expect(backdropLiteralOn(line), line).toBe(false);

    const motionBad = [
      "transition: filter 300ms;",
      "  transition: opacity 200ms, filter 300ms;",
      'className="transition-[filter,opacity] duration-200"',
      'className="animate-[fade_{filter:blur(4px)}] duration-300"',
      'className="hover:transition-[opacity,filter] "',
    ];
    for (const line of motionBad) expect(filterInMotion(line), line).toBe(true);
    const motionGood = [
      "transition: background-color 200ms;",
      'className="transition-all hover:scale-105"',
      'className="transition-opacity duration-200"',
      "const filter = (x) => x;",
      'className="blur-sm transition-shadow"',
    ];
    for (const line of motionGood) expect(filterInMotion(line), line).toBe(false);

    const willBad = ["will-change: filter;", 'className="will-change-transform"', 'className="[will-change:transform]"', "transition: transform 200ms; will-change: transform"];
    for (const line of willBad) expect(hasWillChange(line), line).toBe(true);
    const willGood = ["will-changer: 1;", "--will-change-x: 1;", "const willChange = 1;", 'className="my-will-change"', "const filter = (x) => x;"];
    for (const line of willGood) expect(hasWillChange(line), line).toBe(false);
  });
});

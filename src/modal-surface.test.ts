/**
 * 弹窗面守卫（v0.10.1 需求1 A4-1 补修；渲染护栏 src/render-perf-guard.test.ts 的配套）。
 *
 * 遮罩不再模糊（A4）之后，弹窗和下层内容分开只能靠弹窗自己的面。主题向导做的背景图配色会把全局底色
 * 调成透明（好让背景图透出来）——只写全局底色的面板在这种配色下整块是透明的，下层文字直接叠进弹窗
 *（v0.9.6 需求10 当时靠遮罩模糊掩盖，遮罩一去模糊就露出来）。所以压暗遮罩后面的面板一律用
 * 「弹窗面的底」：`bg-[image:var(--surface-panel)]`——全局底色在上、「弹窗」那一层的颜色垫底，
 * 普通配色下和只用全局底色一模一样。
 *
 * 四条，扫 `src/` 下非测试的 .tsx / .css：
 * 1. 令牌本身是两层，顺序不能反：先全局底色，再垫底的那层。
 * 2. 压暗遮罩（铺满 + 遮罩令牌 bg-(--scrim-soft|standard|heavy)）后面紧跟的那块面板，不许只写全局底色。
 * 3. Radix 弹窗的内容面和遮罩是两个组件，第 2 条够不着——登记在册逐个查。
 * 4. 往统一弹窗 / Radix 弹窗上传「不要这层底」的，必须登记理由。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const srcRoot = join(__dirname);
/** 弹窗面的底（令牌在 index.css 的 --surface-panel）。 */
const SURFACE = "bg-[image:var(--surface-panel)]";
/** 不要这层底——只有登记过的可以用。 */
const NO_SURFACE = "bg-[image:none]";

/** 铺满 + 压暗：遮罩。压暗走遮罩令牌（--scrim 的三档，颜色由主题契约定）。 */
const isMask = (line: string) => /\binset-0\b/.test(line) && /\bbg-\(--scrim-(?:soft|standard|heavy)\)/.test(line);
/** 浮在遮罩上的面板：带投影的圆角块。 */
const isPanel = (line: string) => /\bshadow-(?:2xl|xl|lg)\b/.test(line) && /\brounded-(?:lg|xl|2xl)\b/.test(line);

/** 内容面和遮罩分开写的（Radix 弹窗的两个组件），或者遮罩在别的组件里的（统一弹窗里自己画的卡片）：
 *  文件（相对 src/）→ 认出那一行的片段。 */
const CONTENT_SITES: Array<{ file: string; anchor: string }> = [
  { file: "components/ui/dialog.tsx", anchor: "fixed top-[50%] left-[50%] z-50 grid" },
  { file: "components/hybrid-install-confirmation.tsx", anchor: "shrink-0 rounded-xl border border-l4" },
  { file: "components/hybrid-install-confirmation.tsx", anchor: "shrink-0 rounded-xl border border-l3" },
];

/** 故意不要这层底的：文件（相对 src/）→ 登记的写法（整条 className 须原样出现）和理由。 */
const NO_SURFACE_OK: Record<string, Array<{ code: string; reason: string }>> = {
  "components/hybrid-install-confirmation.tsx": [
    { code: `className="w-auto max-w-none border-0 bg-transparent shadow-none ${NO_SURFACE}"`, reason: "混合插件安装确认：外框不要面，里面是自己画的卡片" },
  ],
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (["__stubs__", "__mocks__", "__fixtures__", "node_modules"].includes(entry)) continue;
      sourceFiles(full, out);
      continue;
    }
    if (/\.(tsx|css)$/.test(entry) && !/\.(test|spec)\.(tsx|ts)$/.test(entry) && !/\.d\.ts$/.test(entry)) out.push(full);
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

/** 某个文件里统一弹窗 / Radix 弹窗上写的 className（字符串写法的那一种）。 */
function modalClassNames(file: { file: string; text: string }): string[] {
  const source = ts.createSourceFile(file.file, file.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(source);
      if (tag === "UniModal" || tag === "DialogContent" || tag === "AlertDialogContent") {
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || attr.name.getText(source) !== "className" || !attr.initializer) continue;
          if (ts.isStringLiteral(attr.initializer)) out.push(`className="${attr.initializer.text}"`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** 遮罩之后多远以内找它压着的那块面板（HTML 放大的面板离遮罩 18 行）。 */
export const PANEL_LOOKAHEAD = 20;

/** 一段源码里「压暗遮罩后面紧跟的面板只写了全局底色」的地方：行号 + 那一行。
 *  每块遮罩管到下一块遮罩或 PANEL_LOOKAHEAD 行之内的第一块面板为止。 */
export function findBarePanels(text: string): Array<{ no: number; line: string }> {
  const hits: Array<{ no: number; line: string }> = [];
  const lines = codeLines(text);
  for (let i = 0; i < lines.length; i++) {
    if (!isMask(lines[i].line)) continue;
    const panel = lines.slice(i + 1, i + 1 + PANEL_LOOKAHEAD).find((entry) => isMask(entry.line) || isPanel(entry.line));
    if (panel && isPanel(panel.line) && /\bbg-background\b/.test(panel.line) && !panel.line.includes(SURFACE)) {
      hits.push({ no: panel.no, line: panel.line });
    }
  }
  return hits;
}

describe("弹窗面守卫（v0.10.1 需求1 A4-1 补修）", () => {
  it("令牌：弹窗面的底是两层——全局底色在上、「弹窗」那一层的颜色垫底", () => {
    const css = files.find((f) => f.file === "index.css")?.text ?? "";
    const decl = css.match(/--surface-panel:\s*([^;]+);/);
    expect(decl, "index.css 里要有 --surface-panel").not.toBeNull();
    const layers = decl![1].split(/,\s*(?=linear-gradient)/).map((layer) => layer.trim());
    expect(layers).toEqual([
      "linear-gradient(var(--color-background), var(--color-background))",
      "linear-gradient(var(--color-layer-3), var(--color-layer-3))",
    ]);
  });

  it("压暗遮罩后面的面板不只写全局底色", () => {
    const hits: string[] = [];
    let masks = 0;
    for (const { file, text } of files) {
      if (!file.endsWith(".tsx")) continue;
      masks += codeLines(text).filter((entry) => isMask(entry.line)).length;
      for (const { no, line } of findBarePanels(text)) hits.push(`${file}:${no}  ${line.slice(0, 80)}`);
    }
    expect(masks, "一个遮罩都没扫到，判法失效了").toBeGreaterThan(0);
    expect(hits).toEqual([]);
  });

  it("内容和遮罩分开写的内容面（登记在册）用弹窗面的底", () => {
    for (const { file, anchor } of CONTENT_SITES) {
      const lines = codeLines(files.find((f) => f.file === file)?.text ?? "");
      const line = lines.find((entry) => entry.line.includes(anchor));
      expect(line, `${file}：认内容面的那一行`).toBeDefined();
      expect(line!.line.includes(SURFACE), `${file}:${line!.no} 内容面要用 ${SURFACE}`).toBe(true);
      expect(/\bbg-background\b/.test(line!.line), `${file}:${line!.no} 内容面不要再写全局底色`).toBe(false);
    }
  });

  it("往统一弹窗 / Radix 弹窗上传「不要这层底」的，都登记了理由", () => {
    const unregistered: string[] = [];
    const used = new Map<string, string[]>();
    for (const file of files) {
      if (!file.file.endsWith(".tsx")) continue;
      for (const code of modalClassNames(file)) {
        if (!code.includes(NO_SURFACE) && !/\bbg-none\b/.test(code)) continue;
        used.set(file.file, [...(used.get(file.file) ?? []), code]);
        if (!(NO_SURFACE_OK[file.file] ?? []).some((entry) => entry.code === code)) unregistered.push(`${file.file}  ${code.slice(0, 90)}`);
      }
    }
    expect(unregistered).toEqual([]);
    const stale: string[] = [];
    for (const [file, entries] of Object.entries(NO_SURFACE_OK)) {
      for (const entry of entries) {
        if (!(used.get(file) ?? []).includes(entry.code)) stale.push(`${file}：${entry.code}`);
        if (entry.reason.trim().length < 8) stale.push(`${file}：${entry.code}（理由太短）`);
      }
    }
    expect(stale, "登记了却不再使用的条目").toEqual([]);
  });

  it("守卫自检：认得出遮罩、面板和各种写法，不是空转", () => {
    const mask = ['<div className="fixed inset-0 bg-(--scrim-standard)" />', '<div className="absolute inset-0 z-50 bg-(--scrim-heavy) " />'];
    for (const line of mask) expect(isMask(line), line).toBe(true);
    // 铺满但不压暗的（加载中那一层用的是全局底色）、压暗但不铺满的，都不算遮罩
    for (const line of ['className="absolute inset-0 bg-background/80"', 'className="fixed inset-x-0 top-0 bg-(--scrim-standard)"']) expect(isMask(line), line).toBe(false);

    const panel = [
      'className="relative rounded-xl border bg-background shadow-2xl"',
      'className="w-[min(520px,92vw)] overflow-hidden rounded-xl border border-border bg-background shadow-2xl"',
    ];
    for (const line of panel) expect(isPanel(line), line).toBe(true);
    // 有投影但不是圆角块的（按钮、小圆片）、有圆角但没有投影的（普通卡片），都不算
    for (const line of ['className="rounded-md shadow-xs"', 'className="rounded-full border px-4 py-1.5"', 'className="rounded-xl border bg-background p-3"']) {
      expect(isPanel(line), line).toBe(false);
    }

    // 判法在真实的几种写法上给出的结论
    const bad = 'className="rounded-xl border border-border bg-background shadow-2xl"';
    const good = [`className="rounded-xl border border-border ${SURFACE} shadow-2xl"`, 'className="rounded-xl border bg-popover shadow-2xl"'];
    expect(/\bbg-background\b/.test(bad) && !bad.includes(SURFACE)).toBe(true);
    for (const line of good) expect(/\bbg-background\b/.test(line) && !line.includes(SURFACE), line).toBe(false);

    // 扫描本身：遮罩后面那块面板认得出——离得远的（HTML 放大那样隔十几行）也认得出；
    // 用了弹窗面的底的、用了别的底色的，都不报
    const maskLine = '<div className="fixed inset-0 bg-(--scrim-standard)" />';
    const filler = Array.from({ length: 16 }, (_, i) => `      <div key={i} className="flex items-center gap-1">${i}</div>`);
    const scan = (panel: string) => findBarePanels([maskLine, ...filler, panel].join("\n"));
    expect(scan(bad).map((hit) => hit.no)).toEqual([18]);
    expect(scan(good[0])).toEqual([]);
    expect(scan(good[1])).toEqual([]);
  });
});

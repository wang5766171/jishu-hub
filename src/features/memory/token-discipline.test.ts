/**
 * 记忆这一面按令牌重刷的纪律（v0.10.1 需求1 B3-1，风格「紧凑工作台」）。
 *
 * 扫 src/features/memory 下非测试的 .tsx 和两个页面（记忆与进化、个性化指令），守九件事：
 * 1. 描边走四档令牌（border-l1..l4），不再用旧的 border-border；
 * 2. 填充走 bg-fill（内嵌说明块 / 条目块），不再用旧的 bg-muted；
 * 3. Tailwind 默认的投影一处不留——浮层用光效令牌；
 * 4. 清单行最小 32px、圆角 10px；
 * 5. 列表框是卡片：14px 圆角 + hairline 默认描边 + 卡片面；
 * 6. 搜索框带悬浮提示，提示就是完整的占位文字（占位被截断时鼠标一放看得到全称）；
 * 7. 钉住页自己带不透明的面（背景图配色下不透出底下的消息）；
 * 8. 写死的高度（h-6 ~ h-10）只许出现在登记过的地方（图标和骨架块的尺寸，不是控件）；
 * 9. 两个筛选用的下拉和搜索框的聚焦写法一致（描边换 ring + 3px 的一圈）。
 * jsdom 没有布局，真实像素由场景包 `v0101-ui` 的 UL-20 在开发实例上量。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname);
const PAGES = ["../../pages/memory-evolve-page.tsx", "../../pages/memory-instruction-page.tsx"].map((rel) => path.resolve(ROOT, rel));

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) {
      if (["__fixtures__", "__mocks__", "node_modules"].includes(entry)) continue;
      sourceFiles(full, out);
      continue;
    }
    if (/\.tsx$/.test(entry) && !/\.(test|spec)\.tsx$/.test(entry)) out.push(full);
  }
  return out;
}

const FILES = [...sourceFiles(ROOT), ...PAGES];
const rel = (full: string) => path.relative(ROOT, full).split(path.sep).join("/");
/** 注释行不算（注释里会提到类名）。 */
const LINES = FILES.flatMap((file) =>
  fs
    .readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .map((text, index) => ({ file: rel(file), no: index + 1, text }))
    .filter((l) => !/^(\*|\/\/|\{\/\*)/.test(l.text.trim())),
);
const read = (file: string) => fs.readFileSync(path.resolve(ROOT, file), "utf-8");
const withLine = (needle: string) => LINES.filter((l) => l.text.includes(needle));
const at = (lines: Array<{ file: string; no: number }>) => lines.map((l) => `${l.file}:${l.no}`);

/** 登记表：哪一行允许出现写死的高度。每条写明为什么。 */
const HEIGHT_LITERS_OK: Array<{ file: string; has: string; why: string }> = [
  { file: "memory-manager.tsx", has: 'className="mx-auto h-8 w-8 text-muted-foreground"', why: "空态里的大图标" },
  { file: "session-pinned-page.tsx", has: 'className="mx-auto h-8 w-8 text-muted-foreground"', why: "空态里的大图标" },
  { file: "session-pinned-page.tsx", has: 'className="h-8 w-full"', why: "加载骨架块" },
  { file: "session-pinned-page.tsx", has: 'className="h-10 w-full"', why: "加载骨架块" },
  { file: "project-instructions-panel.tsx", has: 'className="h-6 w-40"', why: "加载骨架块" },
];

describe("记忆这一面按令牌重刷的纪律（v0.10.1 需求1 B3-1）", () => {
  it("描边走四档令牌：不再出现旧的 border-border", () => {
    expect(at(LINES.filter((l) => /\bborder-border\b/.test(l.text)))).toEqual([]);
  });

  it("填充走 bg-fill：不再出现旧的 bg-muted（含带透明度的写法）", () => {
    expect(at(LINES.filter((l) => /\bbg-muted\b/.test(l.text)))).toEqual([]);
  });

  it("Tailwind 默认的投影一处不留（浮层用光效令牌）", () => {
    expect(at(LINES.filter((l) => /\bshadow-(?:xs|sm|md|lg|xl|2xl)\b/.test(l.text)))).toEqual([]);
    // 用上的光效令牌：钉住页（盖在消息区上的浮层）、钉入提示（飘着的胶囊）、历史面板（弹层）
    expect(read("session-pinned-page.tsx")).toContain("shadow-prominent");
    expect(read("pin-notice.tsx")).toContain("shadow-prominent");
    expect(read("../../pages/memory-instruction-page.tsx")).toContain("shadow-prominent");
  });

  it("清单行最小 32px、圆角 10px：记忆行、新建记忆行、钉住行、项目行", () => {
    const ROW = /rounded-md px-[23] py-2 text-left/;
    const rows = LINES.filter((l) => ROW.test(l.text));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(at(rows.filter((l) => !l.text.includes("min-h-(--row-h)")))).toEqual([]);
    for (const file of ["memory-list.tsx", "session-pinned-page.tsx", "project-memory-section.tsx"]) {
      // 登记过的每一处还在（哪天行的高矮写法变了，这里会红，提醒更新守卫）
      expect(rows.some((l) => l.file === file), file).toBe(true);
    }
  });

  it("列表框是卡片：14px 圆角 + hairline 默认描边 + 卡片面", () => {
    // 列表框的元素上 className 在前、role="listbox" 在后（可能隔一行）：按元素读它的类名
    const boxes: Array<{ file: string; className: string }> = [];
    for (const file of FILES) {
      const text = fs.readFileSync(file, "utf-8");
      for (const m of text.matchAll(/className="([^"]*)"\s+role="listbox"/g)) boxes.push({ file: rel(file), className: m[1] });
    }
    expect(boxes.length).toBeGreaterThanOrEqual(2);
    for (const box of boxes) expect(box.className, box.file).toContain("rounded-lg border border-l2 bg-card");
  });

  it("搜索框带悬浮提示，提示就是完整的占位文字", () => {
    const source = read("memory-list.tsx");
    expect(source).toMatch(/type="search"[\s\S]{0,900}?title=\{t\("memory\.searchPlaceholder"\)\}/);
  });

  it("会截断的地方都有悬浮全称：记忆行、钉住行、对话记忆面板里的记忆条目和钉住条目", () => {
    const must: Array<[file: string, pattern: RegExp]> = [
      ["memory-list.tsx", /data-memory-row=\{entry\.file\}[\s\S]{0,500}?title=\{stale \? t\("memory\.staleRowHint"\) : `\$\{entry\.file\}\\n\$\{snippet \?\? entry\.summary\}`\}/],
      ["session-pinned-page.tsx", /data-pin-row=\{id\}[\s\S]{0,300}?title=\{title\}/],
      ["dialog-memory-panel.tsx", /data-memory-head=\{head\.entry\.file\}[\s\S]{0,300}?title=\{`\$\{head\.entry\.file\}\\n\$\{head\.entry\.summary \?\? ""\}`\}/],
      ["dialog-memory-panel.tsx", /data-memory-pin=\{item\.id\}[\s\S]{0,300}?title=\{item\.summary \? `\$\{item\.summary\}\\n\$\{item\.content\}` : item\.content\}/],
    ];
    for (const [file, pattern] of must) expect(read(file), file).toMatch(pattern);
  });

  it("钉住页自己带不透明的面：不再只写全局底色（背景图配色下是透明的）", () => {
    const page = withLine("data-session-pinned-page={sessionId}");
    expect(page).toHaveLength(1);
    expect(page[0].text).toContain("bg-[image:var(--surface-panel)]");
    expect(page[0].text).not.toMatch(/\bbg-background\b/);
    // 弹出来的历史面板同理
    const history = withLine('data-testid="memory-history-panel"');
    expect(history[0].text).toContain("bg-[image:var(--surface-panel)]");
  });

  it("写死的高度（h-6 ~ h-10）只出现在登记过的地方（图标和骨架块的尺寸，不是控件）", () => {
    const HEIGHT = /\bh-(?:6|7|8|9|10)\b/;
    const seen = new Map(HEIGHT_LITERS_OK.map((item) => [`${item.file}｜${item.has}`, 0]));
    const offenders: string[] = [];
    for (const l of LINES) {
      if (!HEIGHT.test(l.text)) continue;
      const hit = HEIGHT_LITERS_OK.find((item) => l.file.endsWith(item.file) && l.text.includes(item.has));
      if (hit) seen.set(`${hit.file}｜${hit.has}`, (seen.get(`${hit.file}｜${hit.has}`) ?? 0) + 1);
      else offenders.push(`${l.file}:${l.no}  ${l.text.trim().slice(0, 70)}`);
    }
    expect(offenders).toEqual([]);
    const unused = [...seen.entries()].filter(([, n]) => n === 0).map(([k]) => k).join("；");
    expect([...seen.values()].every((n) => n > 0), `登记了却没再出现：${unused}`).toBe(true);
  });

  it("两个筛选用的下拉和搜索框的聚焦写法一致：描边换成 ring 之外再叠一圈 3px 的 ring（键盘 Tab 到的时候有看得见的焦点框）", () => {
    const list = fs.readFileSync(path.resolve(ROOT, "memory-list.tsx"), "utf8");
    const select = /const SELECT_CLASS = "([^"]+)"/.exec(list)?.[1] ?? "";
    // 共用输入框和这里的搜索框都是这三句一起写；8 镜头的键盘镜头查出来下拉只换了描边颜色、没有那一圈
    for (const cls of ["focus-visible:border-ring", "focus-visible:ring-[3px]", "focus-visible:ring-ring/50", "transition-[color,box-shadow]"]) {
      expect(select, `筛选下拉缺 ${cls}`).toContain(cls);
    }
  });
});

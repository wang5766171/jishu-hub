/**
 * 指挥台按令牌重刷的纪律（v0.10.1 需求1 B1-5，风格「紧凑工作台」）。
 *
 * 扫 src/features/command-center 下非测试的 .tsx，守六件事：
 * 1. 描边走四档令牌（border-l1..l4），不再用旧的 border-border；
 * 2. 填充走 bg-fill（内嵌说明块 / 标签），不再用旧的 bg-muted；
 * 3. 选中态是中性的「选中底 + 最强一档描边」，不铺强调色（强调色只上在单选点 / 图标这类指示件上）；
 * 4. 清单行 32px、圆角 10px；一级卡片 14px 圆角 + hairline 默认描边；
 * 5. Tailwind 默认的投影只许出现在照抄输入框样式的两处（随共用输入框走）；
 * 6. 写死的高度（h-7 / h-8 / h-9）只许出现在登记过的地方。
 * jsdom 没有布局，真实像素由场景包 `v0101-ui` 的 UL-19 在开发实例上量。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname);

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

const rel = (full: string) => path.relative(ROOT, full).split(path.sep).join("/");
// 注释行不算（注释里会提到类名）
const LINES = sourceFiles(ROOT).flatMap((file) =>
  fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((text, index) => ({ file: rel(file), no: index + 1, text }))
    .filter((l) => !/^(\*|\/\/)/.test(l.text.trim())),
);
const read = (file: string) => fs.readFileSync(path.resolve(ROOT, file), "utf8");
const withLine = (needle: string) => LINES.filter((l) => l.text.includes(needle));

/** 登记表：哪一行允许出现什么。每条写明为什么。 */
const HEIGHT_LITERS_OK: Array<{ file: string; has: string; why: string }> = [
  // 曾经登记在这里的四个输入框（重新分派 / 安排下一批 / 推进 / 答复）写的是 `h-8`，说好「按钮接令牌时一起换」；
  // 按钮早就接了 `--control-h-md`，输入框一直没换——全局字号不是 16px 时就和旁边的按钮差一截（15px 时 30 对 32，
  // 2026-12-11 集中测试 UL-19 量到），密度设置也管不到它们。现在四处都走令牌，由下面那条「同高」用例守着。
  { file: "components/picker-menu.tsx", has: '"flex h-9 w-full min-w-0 items-center', why: "选择器的触发钮照抄共用输入框的高度" },
  { file: "components/right-sidebar.tsx", has: "relative flex h-8 w-8 items-center justify-center rounded-lg", why: "能力中心的小钮，和会话页那一枚同款；它和详情第一行的按钮对齐是按这个尺寸调过的" },
];
/** 照抄输入框样式、带着 Tailwind 默认投影的三处（共用输入框自己也是这样写的）。 */
const DEFAULT_SHADOW_OK: Array<{ file: string; has: string }> = [
  { file: "components/picker-menu.tsx", has: '"flex h-9 w-full min-w-0 items-center' },
  { file: "components/create-task-form.tsx", has: '"min-h-20 w-full resize-y rounded-md border border-input' },
  // v0.10.2 需求15：追加 / 编辑步骤的表单，多行输入照抄新建表单的那一个。
  { file: "components/step-editor.tsx", has: '"min-h-20 w-full resize-y rounded-md border border-input' },
];

describe("指挥台按令牌重刷的纪律（v0.10.1 需求1 B1-5）", () => {
  it("描边走四档令牌：不再出现旧的 border-border", () => {
    expect(LINES.filter((l) => /\bborder-border\b/.test(l.text)).map((l) => `${l.file}:${l.no}`)).toEqual([]);
  });

  it("填充走 bg-fill：不再出现旧的 bg-muted（含带透明度的写法）", () => {
    expect(LINES.filter((l) => /\bbg-muted\b/.test(l.text)).map((l) => `${l.file}:${l.no}`)).toEqual([]);
  });

  it("选中态是中性的：审批档的单选卡、项目范围的标签都是「选中底 + 最强一档描边」，不铺强调色", () => {
    const tier = withLine('checked ? "').filter((l) => l.file === "components/tier-selector.tsx" && l.text.includes("hover:bg-hover"));
    expect(tier).toHaveLength(1);
    expect(tier[0].text).toContain('checked ? "border-l4 bg-active" : "border-l2 hover:bg-hover"');
    expect(tier[0].text).not.toMatch(/primary|accent/);
    // 单选点本身保留强调色（指示件）
    const dot = read("components/tier-selector.tsx");
    expect(dot).toContain('checked ? "border-primary" : "border-muted-foreground/40"');
    expect(dot).toContain('checked && <span className="h-1.5 w-1.5 rounded-full bg-primary" />');
    // 项目范围的标签：选中的不再是实色强调胶囊
    const scope = read("components/create-task-form.tsx");
    expect(scope).toContain('? "border-l4 bg-active font-medium text-foreground"');
    expect(scope).toContain(': "border-l2 text-foreground hover:bg-hover"');
  });

  it("清单行 32px、圆角 10px：选择器的选项、批次标题行、产物文件行", () => {
    const rows: Array<[string, string]> = [
      ["components/picker-menu.tsx", '"flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-2.5 text-left text-xs transition-fast hover:bg-hover'],
      ["components/start-from-conversation.tsx", "flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-2.5 text-left text-xs transition-fast hover:bg-hover"],
      ["components/batch-group.tsx", "group flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-2 text-left hover:bg-hover"],
      ["components/task-artifacts-section.tsx", "flex min-h-(--row-h) min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"],
    ];
    for (const [file, needle] of rows) expect(read(file), `${file}：${needle.slice(0, 40)}`).toContain(needle);
  });

  it("各面区块之间用间距刻度上的 16px（gap-4），不用刻度外的 20px", () => {
    // 设计的间距档位只有 4 / 8 / 12 / 16 / 24：gap-5（20px）不在档位上。看板和新建任务表单都按 16px。
    expect(LINES.filter((l) => /\bgap-5\b/.test(l.text)).map((l) => `${l.file}:${l.no}`)).toEqual([]);
    expect(read("components/task-detail.tsx").split("gap-4").length - 1).toBeGreaterThanOrEqual(4);
    expect(read("components/create-task-form.tsx").split("gap-4").length - 1).toBeGreaterThanOrEqual(3);
  });

  it("一级卡片 14px 圆角 + hairline 默认描边：任务设置卡、步骤卡、需要你处理的卡、步骤会话面板", () => {
    const cards: Array<[string, string, number]> = [
      ["components/task-detail.tsx", "flex flex-col gap-4 rounded-lg border border-l2 bg-card p-4", 1],
      ["components/step-card.tsx", "rounded-lg border border-l2 bg-card p-3", 1],
      ["components/attention-panel.tsx", "rounded-lg border border-l2 bg-card p-3", 1],
      // 审批请求卡：错误色的描边留着（要人处理的事一眼认得出），圆角同卡片
      ["components/attention-panel.tsx", "rounded-lg border border-destructive/40 bg-card p-3", 1],
      ["components/step-session-panel.tsx", "flex flex-col gap-1 rounded-lg border border-l2 bg-card p-2", 1],
    ];
    for (const [file, needle, times] of cards) {
      expect(read(file).split(needle).length - 1, `${file}：${needle.slice(0, 40)}`).toBe(times);
    }
    // 方案卡和分派方案面板是强调卡（描边是强调色），圆角同卡片
    for (const file of ["components/plan-card.tsx", "components/plan-confirm-panel.tsx", "components/role-picker.tsx"]) {
      expect(LINES.filter((l) => l.file === file && /\brounded-xl\b/.test(l.text)).map((l) => `${file}:${l.no}`)).toEqual([]);
    }
  });

  it("内嵌的说明块 / 标签用填充令牌 bg-fill（分派者附言、步骤原文、原始请求、动态、项目范围标签、方案卡原文）", () => {
    const fills: Array<[string, number]> = [
      ["components/lead-action-note.tsx", 1],
      ["components/attention-panel.tsx", 2],
      ["components/plan-card.tsx", 1],
      ["components/step-card.tsx", 1],
      ["components/task-detail.tsx", 2],
      ["components/timeline.tsx", 1],
    ];
    for (const [file, times] of fills) {
      expect(read(file).split("bg-fill").length - 1, file).toBeGreaterThanOrEqual(times);
    }
  });

  it("Tailwind 默认的投影只出现在照抄输入框样式的两处", () => {
    const DEFAULT_SHADOW = /\bshadow-(?:xs|sm|md|lg|xl|2xl)\b/;
    const seen = new Map(DEFAULT_SHADOW_OK.map((item) => [`${item.file}｜${item.has}`, 0]));
    const offenders: string[] = [];
    for (const l of LINES) {
      if (!DEFAULT_SHADOW.test(l.text)) continue;
      const hit = DEFAULT_SHADOW_OK.find((item) => item.file === l.file && l.text.includes(item.has));
      if (hit) seen.set(`${hit.file}｜${hit.has}`, (seen.get(`${hit.file}｜${hit.has}`) ?? 0) + 1);
      else offenders.push(`${l.file}:${l.no}  ${l.text.trim().slice(0, 60)}`);
    }
    expect(offenders).toEqual([]);
    // 登记过的每一处还在（登记失效要删）
    const unusedShadows = [...seen.entries()].filter(([, n]) => n === 0).map(([k]) => k).join("；");
    expect([...seen.values()].every((n) => n > 0), `登记了却没再出现：${unusedShadows}`).toBe(true);
    // 能力中心的小钮接的是光效令牌（会话页那一枚同款）
    expect(read("components/right-sidebar.tsx")).toContain("rounded-lg border border-l2 bg-background/90 shadow-lift backdrop-menu");
  });

  it("写死的高度（h-7 / h-8 / h-9）只出现在登记过的地方", () => {
    const HEIGHT = /\b(?:file:)?h-(?:7|8|9)\b/;
    const seen = new Map(HEIGHT_LITERS_OK.map((item) => [`${item.file}｜${item.has}`, 0]));
    const offenders: string[] = [];
    for (const l of LINES) {
      if (!HEIGHT.test(l.text)) continue;
      const hit = HEIGHT_LITERS_OK.find((item) => item.file === l.file && l.text.includes(item.has));
      if (hit) seen.set(`${hit.file}｜${hit.has}`, (seen.get(`${hit.file}｜${hit.has}`) ?? 0) + 1);
      else offenders.push(`${l.file}:${l.no}  ${l.text.trim().slice(0, 60)}`);
    }
    expect(offenders).toEqual([]);
    const unusedHeights = [...seen.entries()].filter(([, n]) => n === 0).map(([k]) => k).join("；");
    expect([...seen.values()].every((n) => n > 0), `登记了却没再出现：${unusedHeights}`).toBe(true);
  });

  it("和「小」按钮并排的输入框，高度和按钮走同一个令牌：重新分派、安排下一批、推进、答复", () => {
    // 这四处以前写的是 `h-8`（跟着全局字号走），旁边的按钮是 `--control-h-md`（32px × 密度）：全局字号 15px 时
    // 输入框 30、按钮 32（2026-12-11 集中测试 UL-19 量到），密度调了也只有按钮跟着变。
    for (const file of ["components/task-detail.tsx", "components/add-batch.tsx", "components/step-actions.tsx", "components/attention-panel.tsx"]) {
      expect(read(file), file).toContain('className="h-(--control-h-md) flex-1 text-sm"');
    }
  });
});

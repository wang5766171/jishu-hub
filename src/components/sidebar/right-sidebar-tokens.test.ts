/**
 * 公共右栏（外壳与住客）按令牌重刷的纪律（v0.10.1 需求1 B5-1，风格「紧凑工作台」）。
 *
 * 扫外壳、三种住客和它们弹出来的浮层这些文件，守六件事：
 * 1. 描边走四档令牌（border-l1..l4），不再用旧的 border-border；
 * 2. 填充走 bg-fill / bg-active，不再用旧的 bg-muted；
 * 3. 投影只用光效令牌：Tailwind 默认投影和写死的投影一处不留；
 * 4. 贴边的栏用「抬起的面板」、飘着的胶囊和弹层用「突出」、悬浮面板用「柔光」；
 * 5. 能点的东西高度走令牌（胶囊 28px、悬浮面板标题行 36px）；写死的高度只许是登记过的（图标钮、拖放带）；
 * 6. 强调色只留在指示件上（角标、拖拽条、激活态），不拿它当选中底。
 * jsdom 没有布局，真实像素由场景包 `v0101-ui` 的 UL-21 在开发实例上量。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname);
const FILES = [
  "right-sidebar.tsx",
  "../dev/dev-log-center.tsx",
  "../file-viewer/FileViewerPanel.tsx",
  "../../features/session-kernel/plugins/mounts/session-sidebar-layer.tsx",
  "../../features/session-kernel/plugins/mounts/session-panel-layer.tsx",
  "../../features/session-kernel/plugins/mounts/capability-hub-popover.tsx",
  "../../features/session-kernel/plugins/builtin/artifacts.tsx",
  "../../features/command-center/components/right-sidebar.tsx",
].map((rel) => path.resolve(ROOT, rel));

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
const at = (lines: Array<{ file: string; no: number }>) => lines.map((l) => `${l.file}:${l.no}`);

/** 登记表：哪一行允许出现写死的高度。每条写明为什么。 */
const HEIGHT_LITERS_OK: Array<{ file: string; has: string; why: string }> = [
  { file: "session-panel-layer.tsx", has: '"flex h-8 w-8 items-center justify-center rounded-lg border border-l2 bg-background/90 shadow-lift backdrop-menu transition-colors"', why: "能力中心小钮：会话页那一枚，和会话头的按钮同一尺寸（按它调过对齐）" },
  { file: "command-center/components/right-sidebar.tsx", has: '"relative flex h-8 w-8 items-center justify-center rounded-lg border border-l2 bg-background/90 shadow-lift backdrop-menu transition-colors text-muted-foreground hover:text-foreground"', why: "能力中心小钮：指挥台那一枚，和详情第一行的按钮对齐是按这个尺寸调过的" },
  { file: "session-panel-layer.tsx", has: 'className: "top-2 left-1/4 w-1/2 h-8"', why: "拖放的落点带：不是控件，是一条提示带" },
  { file: "session-panel-layer.tsx", has: 'className: "bottom-2 left-1/4 w-1/2 h-8"', why: "拖放的落点带：同上" },
];

describe("公共右栏按令牌重刷的纪律（v0.10.1 需求1 B5-1）", () => {
  it("描边走四档令牌：不再出现旧的 border-border", () => {
    expect(at(LINES.filter((l) => /\bborder-border\b/.test(l.text)))).toEqual([]);
  });

  it("填充走 bg-fill / bg-active：不再出现旧的 bg-muted（含带透明度的写法）", () => {
    expect(at(LINES.filter((l) => /\bbg-muted\b/.test(l.text)))).toEqual([]);
  });

  it("投影只用光效令牌：Tailwind 默认投影、写死的投影一处不留", () => {
    const offenders = LINES.filter((l) => /\bshadow-(?:xs|sm|md|lg|xl|2xl)\b/.test(l.text) || /\bshadow-\[/.test(l.text));
    expect(at(offenders)).toEqual([]);
  });

  it("三档用法：贴边的栏 shadow-panel、飘着的胶囊和弹层 shadow-prominent、悬浮面板 shadow-soft", () => {
    // 贴边的栏（外壳）
    expect(read("right-sidebar.tsx")).toContain('border-l border-l2 bg-[var(--color-card)] shadow-panel"');
    // 飘着的胶囊：外壳给的、会话面板层给的，两处同款
    for (const [file, needle] of [
      ["right-sidebar.tsx", "flex h-(--control-h-sm) max-w-44 items-center gap-1.5 rounded-full border border-l2 bg-[var(--color-layer-2)] px-3 shadow-prominent backdrop-menu"],
      ["../../features/session-kernel/plugins/mounts/session-panel-layer.tsx", "flex h-(--control-h-sm) max-w-44 items-center gap-1.5 rounded-full border border-l2 bg-[var(--color-layer-2)] px-3 shadow-prominent backdrop-menu"],
    ] as const) {
      expect(read(file), file).toContain(needle);
    }
    // 弹层：能力中心清单、产物中心的清单和两个小菜单
    expect(read("../../features/session-kernel/plugins/mounts/capability-hub-popover.tsx")).toContain("shadow-prominent");
    const artifacts = read("../../features/session-kernel/plugins/builtin/artifacts.tsx");
    expect(artifacts.split("shadow-prominent").length - 1).toBeGreaterThanOrEqual(3);
    expect(artifacts).not.toMatch(/shadow-(?:lg|xl)\b/);
    // 悬浮面板：面和标题行
    const layer = read("../../features/session-kernel/plugins/mounts/session-panel-layer.tsx");
    expect(layer).toContain("flex flex-col rounded-xl border border-l3 bg-[var(--color-layer-2)] shadow-soft backdrop-menu");
    expect(layer).toContain("flex min-h-(--control-h-lg) shrink-0 cursor-grab items-center gap-2 rounded-t-xl border-b border-l1 px-2.5");
  });

  it("能点的、会截断的：胶囊 28px；产物中心的标签行和文件行、日志的筛选片和小钮都走令牌", () => {
    const artifacts = read("../../features/session-kernel/plugins/builtin/artifacts.tsx");
    // 产物中心的标签条（原来写死 h-9）
    expect(artifacts).toContain("flex min-h-(--row-h) shrink-0 items-stretch gap-0.5 border-b border-l1 px-1 pt-1");
    const log = read("../dev/dev-log-center.tsx");
    // 筛选片一行类名（十片共用）、两个图标钮、复制钮：四处都走令牌（源码里各出现一次）
    expect(log).toContain('"inline-flex h-(--control-h-sm) items-center rounded-full border px-2 text-2xs font-medium transition-colors"');
    expect(log.split("flex h-(--control-h-sm) w-(--control-h-sm) items-center justify-center rounded-md").length - 1).toBe(2);
    expect(log).toContain('"inline-flex h-(--control-h-sm) items-center gap-1 rounded-md border border-l2 bg-fill px-2.5 text-2xs font-medium text-foreground transition-fast hover:bg-hover"');
    expect(log).not.toMatch(/\bh-(?:6|7|8|9)\b/);
  });

  it("写死的高度只出现在登记过的地方（图标钮、拖放带），登记过的每一处还在", () => {
    const HEIGHT = /\bh-(?:5|6|7|8|9|10)\b/;
    const seen = new Map(HEIGHT_LITERS_OK.map((item) => [`${item.file}｜${item.has.slice(0, 30)}`, 0]));
    const offenders: string[] = [];
    for (const l of LINES) {
      if (!HEIGHT.test(l.text)) continue;
      const hit = HEIGHT_LITERS_OK.find((item) => l.file.endsWith(item.file) && l.text.includes(item.has));
      if (hit) seen.set(`${hit.file}｜${hit.has.slice(0, 30)}`, (seen.get(`${hit.file}｜${hit.has.slice(0, 30)}`) ?? 0) + 1);
      else offenders.push(`${l.file}:${l.no}  ${l.text.trim().slice(0, 70)}`);
    }
    expect(offenders).toEqual([]);
    const unused = [...seen.entries()].filter(([, n]) => n === 0).map(([k]) => k).join("；");
    expect([...seen.values()].every((n) => n > 0), `登记了却没再出现：${unused}`).toBe(true);
  });

  it("选中态是中性的：产物中心当前的标签、清单里当前那个文件，用选中底，不铺主色淡底、不用旧填充", () => {
    const artifacts = read("../../features/session-kernel/plugins/builtin/artifacts.tsx");
    expect(artifacts).toContain('? "border-l2 bg-active font-medium text-foreground"');
    expect(artifacts).toContain('? "bg-active font-medium text-foreground"');
    expect(artifacts).toContain('"border-l2 bg-active text-foreground"');
    expect(artifacts).not.toMatch(/\? "bg-primary\/15 font-medium text-foreground"/);
  });

  it("文件预览里选中的那一行用选中底", () => {
    expect(read("../file-viewer/FileViewerPanel.tsx")).toContain('? "border-b-2 border-foreground bg-active text-foreground"');
  });
});

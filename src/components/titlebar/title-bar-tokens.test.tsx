/**
 * 标题栏窗框融合（v0.10.1 需求1 B2-2，HDS §3.4；评审 S1）：守「融合」的几条规矩和不能破的拖拽区纪律。
 * ① 一排 40px、没有底线、底色是内容的底；② 左边那一块跟着页面左栏（宽度读左栏报上来的值、右缘有线）；
 * ③ 拖拽区：整排能拖动窗口，按钮都在不让拖的那一层里；④ 折叠时左区跟着侧栏换内容；⑤ 当前标签是抬起的卡；
 * ⑥ 侧栏收起后左区里看不见的按钮不进 Tab（整块 inert，和侧栏本体同一个做法）。
 * 真实的像素和颜色由场景包 `v0101-ui` 的 UL-22 在开发实例上量；左栏怎么报、标题栏怎么跟的实测在 left-column.test.tsx。
 */
import fs from "node:fs";
import path from "node:path";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { tabStops } from "@/lib/tab-order";
import type { LeftColumnStage } from "./left-column";

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string) =>
    Promise.resolve(cmd === "download_update" ? { version: null, installer_path: null } : false),
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: () => Promise.resolve("0.10.1-test") }));
vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({ theme: "colorful" }),
  isBuiltinTheme: (theme: string) => ["light", "colorful", "dark"].includes(theme),
}));

import { TitleBar } from "./title-bar";
import { useTitlebarLeftColumn } from "./left-column";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "../..", rel), "utf8");
/** 内联样式里的「窗口拖拽区」声明（WebkitAppRegion）。jsdom 只在属性上存着它、不写进 style 属性串，所以从属性读。 */
const appRegion = (el: Element) => ((el as HTMLElement).style as unknown as { WebkitAppRegion?: string }).WebkitAppRegion;
/** 元素自己或者它的哪一层祖先被标成了「不让拖」。 */
const insideNoDrag = (el: Element, bar: Element) => {
  for (let node: Element | null = el; node && bar.contains(node); node = node.parentElement) {
    if (appRegion(node) === "no-drag") return true;
  }
  return false;
};

const renderBar = () => render(<TitleBar currentPage="chat" onNavigate={() => {}} tabs={<span data-tabs>标签条</span>} />);
const bar = () => document.querySelector("[data-titlebar]") as HTMLElement;
const left = () => document.querySelector("[data-titlebar-left]") as HTMLElement;

describe("标题栏窗框融合", () => {
  it("TB-1 一排的高度走令牌（40px）、没有底线、底色是内容的底——不再是独立的一条深色横条", () => {
    renderBar();
    expect(bar().className).toContain("h-(--titlebar-h)");
    expect(bar().className).toContain("bg-background");
    expect(bar().className).not.toMatch(/\bborder-b\b/);
    expect(bar().style.background || "(transparent)").not.toMatch(/layer-0/);
    // 令牌本身登记在案
    expect(read("index.css")).toMatch(/--titlebar-h:\s*40px;/);
    expect(read("theme-tokens.test.ts")).toContain('"--titlebar-h"');
  });

  it("TB-2 左边那一块跟着页面左栏：宽度读左栏报上来的值（没有左栏时按内容宽），右缘有线、和下面的左栏连成一条", () => {
    renderBar();
    expect(left().style.width).toBe("var(--titlebar-left-w, max-content)");
    expect(left().className).toContain("border-r");
    // 以前写死 240px，和侧栏的 225px 对不上
    expect(left().className).not.toContain("w-[240px]");
  });

  it("TB-3 拖拽区纪律（评审 S1）：整排能拖动窗口，标签区之外的空白能拖，每个按钮都在不让拖的那一层里", () => {
    renderBar();
    expect(appRegion(bar())).toBe("drag");
    const buttons = [...bar().querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThan(3);
    for (const button of buttons) expect(insideNoDrag(button, bar())).toBe(true);
    // 左区和中间的标签区各自声明能拖（标签区里的标签、按钮由它们自己声明不让拖）
    expect(appRegion(left())).toBe("drag");
    expect([...bar().querySelectorAll("*")].filter((el) => appRegion(el) === "drag").length).toBeGreaterThanOrEqual(2);
  });

  it("TB-4 折叠时左区换内容：展开态是标志 + 管理 / 外观；收起态只剩一枚「外观」小钮（管理在图标栏里）；样式表认折叠阶段", () => {
    renderBar();
    const full = document.querySelector("[data-titlebar-left-full]") as HTMLElement;
    expect(full.querySelector("img")).toBeTruthy();
    expect(within(full).getByRole("button", { name: "管理" })).toBeTruthy();
    expect(within(full).getByRole("button", { name: "外观" })).toBeTruthy();
    const compact = document.querySelector("[data-titlebar-left-compact]") as HTMLElement;
    const compactButtons = [...compact.querySelectorAll("button")];
    expect(compactButtons).toHaveLength(1);
    expect(compactButtons[0].textContent).toBe("");
    expect(compactButtons[0].getAttribute("title")).toBe("外观设置");
    expect(compactButtons[0].className).toContain("h-(--control-h-sm)");
    // 收起态的小钮自己声明不让拖；包着它的那一层铺满左区、不声明——声明了的话小钮两边各十几像素的空白就拖不动窗口了
    expect(appRegion(compactButtons[0])).toBe("no-drag");
    expect(appRegion(compact)).toBeUndefined();

    const css = read("index.css");
    // 宽度和侧栏一起滑；侧栏那一块面：同底、同一条右缘线。
    // 滑动那条规则要求「行首就是 [data-titlebar-left] {，里面的 transition 以 width … var(--ease); 收尾」：
    // 以前只写「{ 后面有 transition: width …」，被下面侧栏面那条规则（同一句后面还跟着底色的过渡）顶替着过了——
    // 把它改成 transition: none，用例照样绿（2026-12-08 变异对照查出来的）。
    expect(css).toMatch(/^\[data-titlebar-left\]\s*\{[^}]*transition:\s*width var\(--dur-slow\) var\(--ease\);\s*\}/m);
    expect(css).toMatch(/:root\[data-left-col-surface="sidebar"\] \[data-titlebar-left\]\s*\{[^}]*background:\s*var\(--color-layer-2\)/);
    // 展开着时紧挨着左区的是侧栏头部块（面板面），所以那时同的是那一块的面
    expect(css).toMatch(/:root\[data-left-col-surface="sidebar"\]\[data-left-col-stage="expanded"\] \[data-titlebar-left\]\s*\{\s*background:\s*var\(--color-layer-1\)/);
    // 展开态的内容只在停稳的展开态显示；收起态的小钮只在停稳的收起态显示
    for (const stage of ["collapsing", "collapsed", "expanding"]) {
      expect(css).toContain(`:root[data-left-col-stage="${stage}"] [data-titlebar-left-full]`);
    }
    expect(css).toMatch(/:root:not\(\[data-left-col-stage="collapsed"\]\) \[data-titlebar-left-compact\]\s*\{\s*display:\s*none;/);
  });

  it("TB-5 当前项目标签是抬起的卡（卡片的底），落在和内容同一个底色的那一排上还看得出来", () => {
    const source = read("components/titlebar/project-tabs.tsx");
    expect(source).toContain("bg-card text-foreground");
    expect(source).not.toContain("bg-[var(--color-layer-1)]");
  });

  it("TB-6 两处左栏都向标题栏报了自己的宽度（源码守卫）", () => {
    expect(read("components/sidebar/workspace-sidebar.tsx")).toContain("useTitlebarLeftColumn(");
    expect(read("pages/manage-page.tsx")).toContain("useTitlebarLeftColumn(");
  });

  it("TB-7 标签条、关闭、「+」这些还在：标签区照旧挂在标题栏中间，窗口键四个都在", () => {
    renderBar();
    expect(screen.getByText("标签条")).toBeTruthy();
    for (const name of ["关于", "置顶窗口", "最小化", "最大化", "关闭"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
  });

  it("TB-8 左区放不下两个字标签时省的是「外观」的字（图标和悬浮提示还在），「管理」不缩，不在容器边上硬裁", () => {
    renderBar();
    const full = document.querySelector("[data-titlebar-left-full]") as HTMLElement;
    const manage = within(full).getByRole("button", { name: "管理" });
    const appearance = within(full).getByRole("button", { name: "外观" });
    // 左区和左栏同宽（225px）之后英文的「Appearance」放不下（v0.10.0 时左区 240px 刚好放得下）——
    // 字在自己那一格里省略、图标和悬浮提示还在；「管理」不跟着缩。真机上英文下量左区不出横向溢出：场景包 lenses 的 LS-6。
    expect(manage.className).toMatch(/\bshrink-0\b/);
    expect(appearance.className).toMatch(/\bmin-w-0\b/);
    expect(within(appearance).getByText("外观").className).toMatch(/\btruncate\b/);
    expect(appearance.getAttribute("title")).toBe("外观设置");
    // 不让拖的那一层也要能缩，否则字是在容器边上被硬裁掉的（连按钮的圆角一起）
    expect(appearance.parentElement?.className).toMatch(/\bmin-w-0\b/);
  });

  /** 一个「左栏」替身：只做上报（多宽、哪一块面、折叠到哪一步），不画东西。 */
  function LeftColumn({ stage }: { stage: LeftColumnStage }) {
    useTitlebarLeftColumn({ width: "var(--sidebar-width)", surface: "sidebar", stage });
    return null;
  }
  const mountWithStage = (stage: LeftColumnStage) => (
    <>
      <LeftColumn stage={stage} />
      <TitleBar currentPage="chat" onNavigate={() => {}} tabs={<span data-tabs>标签条</span>} />
    </>
  );
  const fullContent = () => document.querySelector("[data-titlebar-left-full]") as HTMLElement;
  /** 左区里展开态那一块中，Tab 会停下的按钮上的字。 */
  const stopsInFull = () => tabStops(fullContent()).map((el) => el.textContent?.trim());

  it("TB-9 侧栏收起以后，标题栏左区里看不见的「管理」「外观」不在 Tab 的站里、读屏也不读；展开回来又是", () => {
    // 样式表在这三步把这一块藏起来（只淡出 + 鼠标点不到，拿不掉可聚焦）——这里用 inert 补上
    const css = read("index.css");
    for (const stage of ["collapsing", "collapsed", "expanding"]) {
      expect(css).toContain(`:root[data-left-col-stage="${stage}"] [data-titlebar-left-full]`);
    }

    const view = render(mountWithStage("expanded"));
    expect(stopsInFull()).toEqual(["管理", "外观"]);
    expect(fullContent().hasAttribute("inert")).toBe(false);
    expect(fullContent().getAttribute("aria-hidden")).toBeNull();

    for (const stage of ["collapsing", "collapsed", "expanding"] as const) {
      view.rerender(mountWithStage(stage));
      // 整块 inert：里面一个站都没有
      expect(stopsInFull(), stage).toEqual([]);
      expect(fullContent().hasAttribute("inert"), stage).toBe(true);
      expect(fullContent().getAttribute("aria-hidden"), stage).toBe("true");
      // 「管理」「外观」对读屏不再是按钮
      expect(within(fullContent()).queryByRole("button", { name: "管理" }), stage).toBeNull();
      expect(within(fullContent()).queryByRole("button", { name: "外观" }), stage).toBeNull();
    }

    view.rerender(mountWithStage("expanded"));
    expect(stopsInFull()).toEqual(["管理", "外观"]);
    expect(fullContent().hasAttribute("inert")).toBe(false);
  });

  it("TB-10 报过的左栏卸载（换到没有左栏的页面）：标题栏左区回到展开的样子，内容重新可聚焦", () => {
    const view = render(mountWithStage("collapsed"));
    expect(stopsInFull()).toEqual([]);
    view.rerender(<TitleBar currentPage="manage" onNavigate={() => {}} />);
    expect(stopsInFull()).toEqual(["管理", "外观"]);
  });
});

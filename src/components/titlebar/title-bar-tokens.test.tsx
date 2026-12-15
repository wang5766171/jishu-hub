/**
 * 标题栏窗框融合（评审 S1）：守「融合」的几条规矩和不能破的拖拽区纪律。
 * ① 一排 40px、没有底线、底色是内容的底；② 左边那一块跟着页面左栏（宽度读左栏报上来的值、右缘有线）；
 * ③ 拖拽区：整排能拖动窗口，按钮都在不让拖的那一层里；④ 折叠时左区跟着侧栏换内容；⑤ 当前标签是抬起的卡；
 * ⑥ 侧栏收起后左区里看不见的按钮不进 Tab（整块 inert，和侧栏本体同一个做法）。
 * 真实的像素和颜色由场景包 `v0101-ui` 的 UL-22 在开发实例上量；左栏怎么报、标题栏怎么跟的实测在 left-column.test.tsx。
 * 左区左边是标志 + 软件名（Jishu Hub），右边是两枚图标钮：「收起侧栏」（左栏报了怎么收起才有）和系统「设置」。
 */
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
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

  it("TB-4 展开态左边是标志 + 软件名、右边是按钮：「设置」一枚（没有会折叠的左栏在报时只有它）；外观并进设置页以后左上角不再有「外观」入口，收起后这一格换成「展开侧栏」（TB-14）；样式表认折叠阶段", () => {
    renderBar();
    const full = document.querySelector("[data-titlebar-left-full]") as HTMLElement;
    // 左边：标志 + Jishu Hub（项目名不在这里，写在会话列表顶上）
    expect(full.querySelector("img")).toBeTruthy();
    expect(full.querySelector("span")?.textContent).toBe("Jishu Hub");
    expect(within(full).getByRole("button", { name: "设置" })).toBeTruthy();
    // v0.10.1 用户裁决：外观并进了设置页——展开态没有「外观」，收起态原来那一枚「外观」小钮也跟着去掉
    expect(within(full).queryByRole("button", { name: "外观" })).toBeNull();
    expect(within(full).queryByTitle("外观设置")).toBeNull();
    expect(document.querySelector("[data-titlebar-left-compact]")).toBeNull();
    // 没有会折叠的左栏在报（或者报的是管理页那种不会折的）：没有「收起侧栏」
    expect(leftButtonNames()).toEqual(["设置"]);

    const css = read("index.css");
    // 宽度和侧栏一起滑；侧栏那一块面：同底、同一条右缘线。
    // 滑动那条规则要求「行首就是 [data-titlebar-left] {，里面的 transition 以 width … var(--ease); 收尾」：
    // 以前只写「{ 后面有 transition: width …」，被下面侧栏面那条规则（同一句后面还跟着底色的过渡）顶替着过了——
    // 把它改成 transition: none，用例照样绿（2026-12-08 变异对照查出来的）。
    expect(css).toMatch(/^\[data-titlebar-left\]\s*\{[^}]*transition:\s*width var\(--dur-slow\) var\(--ease\);\s*\}/m);
    expect(css).toMatch(/:root\[data-left-col-surface="sidebar"\] \[data-titlebar-left\]\s*\{[^}]*background:\s*var\(--color-layer-2\)/);
    // 停稳的时候左区紧挨着哪一块面就同哪一块：展开着是侧栏头部块（面板面），收起后是图标栏（也是面板面——
    // 左上角那一格的「展开侧栏」是图标栏的第一个钮，不能比下面的按钮深一截）
    expect(css).toMatch(
      /:root\[data-left-col-surface="sidebar"\]\[data-left-col-stage="expanded"\] \[data-titlebar-left\],\s*:root\[data-left-col-surface="sidebar"\]\[data-left-col-stage="collapsed"\] \[data-titlebar-left\]\s*\{\s*background:\s*var\(--color-layer-1\)/,
    );
    // 收起态那一格的「展开侧栏」：停稳在收起态才看得见（过渡中透明、点不到）
    expect(css).toMatch(/:root:not\(\[data-left-col-stage="collapsed"\]\) \[data-titlebar-left-expand\]\s*\{\s*opacity:\s*0;/);
    // 展开态的内容只在停稳的展开态显示
    for (const stage of ["collapsing", "collapsed", "expanding"]) {
      expect(css).toContain(`:root[data-left-col-stage="${stage}"] [data-titlebar-left-full]`);
    }
    // 收起态那一层连同它的样式规则一起去掉了，样式表里不留认不到东西的规则
    expect(css).not.toContain("[data-titlebar-left-compact]");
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

  it("TB-8 「设置」只剩图标：名字在悬浮提示和读屏名字里；不缩（并排的「外观」去掉以后，左区再没有放不下要省的东西）", () => {
    renderBar();
    const full = document.querySelector("[data-titlebar-left-full]") as HTMLElement;
    const manage = within(full).getByRole("button", { name: "设置" });
    expect(manage.getAttribute("title")).toBe("设置");
    expect(manage.getAttribute("aria-label")).toBe("设置");
    // 按钮上没有字：名字只给悬浮提示和读屏
    expect(manage.textContent).toBe("");
    expect(manage.className).toMatch(/\bshrink-0\b/);
    expect(within(full).queryByText("外观")).toBeNull();
  });

  it("TB-13 标志 + 软件名在左区最左边，按钮在右区头：整块撑满左区，软件名占中间、把按钮推到右边", () => {
    renderBar();
    const full = document.querySelector("[data-titlebar-left-full]") as HTMLElement;
    const cls = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/);
    expect(cls(full)).toContain("flex-1");
    // 顺序：标志、软件名、按钮
    const kinds = [...full.children].map((el) => el.tagName.toLowerCase());
    expect(kinds).toEqual(["img", "span", "div"]);
    const name = full.querySelector("span") as HTMLElement;
    for (const token of ["flex-1", "min-w-0", "truncate", "text-sm", "font-semibold"]) expect(cls(name), token).toContain(token);
    const buttons = full.querySelector("div") as HTMLElement;
    for (const token of ["shrink-0"]) expect(cls(buttons), token).toContain(token);
    // 右边留一点，按钮不贴着左区的右缘线
    expect(cls(full)).toContain("pr-2");
    // 按钮都在不让拖窗口的那一层里（标志和软件名留在能拖的那一层：空白处照样能拖动窗口）
    for (const button of buttons.querySelectorAll("button")) expect(insideNoDrag(button, bar())).toBe(true);
    expect(insideNoDrag(name, bar())).toBe(false);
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
  /** 左区里展开态那一块中，Tab 会停下的按钮的名字（只有图标的按钮名字在读屏名字里）。 */
  const stopsInFull = () => tabStops(fullContent()).map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "");

  it("TB-9 侧栏收起以后，标题栏左区里看不见的「设置」不在 Tab 的站里、读屏也不读；展开回来又是", () => {
    // 样式表在这三步把这一块藏起来（只淡出 + 鼠标点不到，拿不掉可聚焦）——这里用 inert 补上
    const css = read("index.css");
    for (const stage of ["collapsing", "collapsed", "expanding"]) {
      expect(css).toContain(`:root[data-left-col-stage="${stage}"] [data-titlebar-left-full]`);
    }

    const view = render(mountWithStage("expanded"));
    expect(stopsInFull()).toEqual(["设置"]);
    expect(fullContent().hasAttribute("inert")).toBe(false);
    expect(fullContent().getAttribute("aria-hidden")).toBeNull();

    for (const stage of ["collapsing", "collapsed", "expanding"] as const) {
      view.rerender(mountWithStage(stage));
      // 整块 inert：里面一个站都没有
      expect(stopsInFull(), stage).toEqual([]);
      expect(fullContent().hasAttribute("inert"), stage).toBe(true);
      expect(fullContent().getAttribute("aria-hidden"), stage).toBe("true");
      // 「设置」对读屏不再是按钮
      expect(within(fullContent()).queryByRole("button", { name: "设置" }), stage).toBeNull();
    }

    view.rerender(mountWithStage("expanded"));
    expect(stopsInFull()).toEqual(["设置"]);
    expect(fullContent().hasAttribute("inert")).toBe(false);
  });

  it("TB-10 报过的左栏卸载（换到没有左栏的页面）：标题栏左区回到展开的样子，内容重新可聚焦", () => {
    const view = render(mountWithStage("collapsed"));
    expect(stopsInFull()).toEqual([]);
    view.rerender(<TitleBar currentPage="manage" onNavigate={() => {}} />);
    expect(stopsInFull()).toEqual(["设置"]);
  });

  /** 一个会折叠的「左栏」替身：除了上报，还报「怎么收起、怎么展开」。 */
  function FoldableLeftColumn({
    stage,
    onCollapse,
    onExpand,
  }: {
    stage: LeftColumnStage;
    onCollapse?: () => void;
    onExpand?: () => void;
  }) {
    useTitlebarLeftColumn({ width: "var(--sidebar-width)", surface: "sidebar", stage, onCollapse, onExpand });
    return null;
  }
  /** 左区里按钮的读屏名字（悬浮提示），没有提示的取文字。 */
  const leftButtonNames = () =>
    [...fullContent().querySelectorAll("button")].map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "");

  it("TB-11 会折叠的左栏在报：右边的按钮是「收起侧栏」+「设置」，前一枚按下去就是左栏报上来的收起动作；管理页那种不会折的左栏没有这一枚", () => {
    const collapseCalls: string[] = [];
    /** 不给 `onCollapse` = 管理页那种不会折叠的左栏。 */
    const mount = (stage: LeftColumnStage, onCollapse?: () => void) => (
      <>
        <FoldableLeftColumn stage={stage} onCollapse={onCollapse} />
        <TitleBar currentPage="chat" onNavigate={() => {}} tabs={<span data-tabs>标签条</span>} />
      </>
    );
    const view = render(mount("expanded", () => collapseCalls.push("第一次")));
    expect(leftButtonNames()).toEqual(["收起侧栏", "设置"]);
    const collapse = within(fullContent()).getByRole("button", { name: "收起侧栏" });
    // 和「设置」一样：不让拖窗口的那一层里、不缩
    expect(insideNoDrag(collapse, bar())).toBe(true);
    expect(collapse.className).toMatch(/\bshrink-0\b/);
    fireEvent.click(collapse);
    expect(collapseCalls).toEqual(["第一次"]);
    // 左栏后来换了收起动作（调用方每次渲染给新的内联函数）：按的时候用的是最新的那一个
    view.rerender(mount("expanded", () => collapseCalls.push("第二次")));
    fireEvent.click(within(fullContent()).getByRole("button", { name: "收起侧栏" }));
    expect(collapseCalls).toEqual(["第一次", "第二次"]);

    // 收起的过程中这一枚跟着整块藏起来：读屏读不到、按不了
    view.rerender(mount("collapsing", () => collapseCalls.push("不该被按到")));
    expect(within(fullContent()).queryByRole("button", { name: "收起侧栏" })).toBeNull();

    // 换到管理页（左栏不会折叠、不报收起动作）：这一枚不画
    view.rerender(mount("expanded"));
    expect(leftButtonNames()).toEqual(["设置"]);
  });

  it("TB-12 报着收起动作的左栏卸载以后，这一枚跟着没有了", () => {
    const view = render(
      <>
        <FoldableLeftColumn stage="expanded" onCollapse={() => {}} />
        <TitleBar currentPage="chat" onNavigate={() => {}} />
      </>,
    );
    expect(leftButtonNames()).toEqual(["收起侧栏", "设置"]);
    view.rerender(<TitleBar currentPage="chat" onNavigate={() => {}} />);
    expect(leftButtonNames()).toEqual(["设置"]);
  });

  it("TB-14 收起 / 展开是一对：展开态右上是「收起侧栏」，收起后左上角那一格换成「展开侧栏」（图标成对），按下去是左栏报上来的展开动作；过渡中它不在 Tab 的站里", () => {
    const foldCalls: string[] = [];
    const mount = (stage: LeftColumnStage, withFold: boolean) => (
      <>
        {withFold && (
          <FoldableLeftColumn stage={stage} onCollapse={() => foldCalls.push("收起")} onExpand={() => foldCalls.push("展开")} />
        )}
        <TitleBar currentPage="chat" onNavigate={() => {}} tabs={<span data-tabs>标签条</span>} />
      </>
    );
    const expandButton = () => document.querySelector("[data-titlebar-left-expand]") as HTMLButtonElement | null;
    const iconOf = (el: Element | null) => el?.querySelector("svg")?.getAttribute("class") ?? "";
    const view = render(mount("expanded", true));
    // 展开态：只有「收起侧栏」，没有「展开侧栏」
    expect(leftButtonNames()).toEqual(["收起侧栏", "设置"]);
    expect(expandButton()).toBeNull();
    expect(iconOf(document.querySelector("[data-titlebar-collapse]"))).toContain("lucide-panel-left-close");

    // 收起（过渡中）：这一枚画出来了，但对辅助技术藏起、不可聚焦
    view.rerender(mount("collapsing", true));
    expect(expandButton()).not.toBeNull();
    expect(expandButton()!.hasAttribute("inert")).toBe(true);
    expect(within(bar()).queryByRole("button", { name: "展开侧栏" })).toBeNull();

    // 停稳在收起态：看得见、按得动；按下去就是左栏报上来的展开动作
    view.rerender(mount("collapsed", true));
    const expand = expandButton()!;
    expect(expand.hasAttribute("inert")).toBe(false);
    expect(expand.getAttribute("aria-label")).toBe("展开侧栏");
    expect(expand.getAttribute("title")).toBe("展开侧栏");
    // 图标和「收起侧栏」是一对（关 / 开）
    expect(iconOf(expand)).toContain("lucide-panel-left-open");
    expect(tabStops(bar()).map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim())).toContain("展开侧栏");
    expect(insideNoDrag(expand, bar())).toBe(true);
    fireEvent.click(expand);
    expect(foldCalls).toEqual(["展开"]);

    // 展开回去：过渡中先藏起，停稳以后不画
    view.rerender(mount("expanding", true));
    expect(expandButton()!.hasAttribute("inert")).toBe(true);
    view.rerender(mount("expanded", true));
    expect(expandButton()).toBeNull();
    expect(leftButtonNames()).toEqual(["收起侧栏", "设置"]);

    // 管理页那种不会折叠的左栏（或者没有左栏）：两枚都没有
    view.rerender(mount("expanded", false));
    expect(leftButtonNames()).toEqual(["设置"]);
    expect(expandButton()).toBeNull();
  });
});

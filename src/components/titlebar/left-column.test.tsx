/**
 * 窗框融合里「左栏报、标题栏跟」的那一半（v0.10.1 需求1 B2-2）：侧栏骨架把「我多宽、折叠走到哪一步、怎么收起」报上去，
 * 标题栏照着同宽、同一步调地折叠，左区那一枚「收起侧栏」按的是报上来的动作。
 * 这里用真实的侧栏骨架 + 假定时器把折叠一步步拨，看根元素上写的东西对不对。
 */
import i18n from "@/i18n";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSessionSidebar, renderTaskSidebar } from "@/components/sidebar/__fixtures__/render-sidebars";
import { useTitlebarLeftCollapse, useTitlebarLeftColumn, useTitlebarLeftExpand } from "./left-column";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/features/session-kernel/session-unread", () => ({ useSessionUnread: () => ({}) }));
vi.mock("@/features/session-kernel/plugins/registry", () => ({ useEnabledSessionPlugins: () => new Set<string>() }));
vi.mock("@/features/session-kernel/shell/menu-page", () => ({ requestMenuPage: vi.fn() }));
vi.mock("@/features/session-kernel/capabilities/composition/loader", () => ({
  composedPlugins: () => [],
  composedVersion: () => 0,
  subscribeComposed: () => () => {},
}));

const html = () => document.documentElement;
/** 根元素上「标题栏左区该多宽、是哪一块面、折叠走到哪一步」。 */
const reported = () => ({
  width: html().style.getPropertyValue("--titlebar-left-w"),
  surface: html().getAttribute("data-left-col-surface"),
  stage: html().getAttribute("data-left-col-stage"),
});
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});
beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve(null));
  html().style.removeProperty("--titlebar-left-w");
  delete html().dataset.leftColSurface;
  delete html().dataset.leftColStage;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("左栏向标题栏报宽度与折叠阶段", () => {
  it("LC-1 侧栏展开时：报的是展开宽、侧栏那一块面、阶段「展开」；侧栏卸载后清掉", () => {
    const { unmount } = renderSessionSidebar();
    expect(reported()).toEqual({ width: "var(--sidebar-width)", surface: "sidebar", stage: "expanded" });
    unmount();
    expect(reported()).toEqual({ width: "", surface: null, stage: null });
  });

  it("LC-2 收起：淡出的时候宽度不变；开始滑的那一步换成图标栏的宽（和侧栏同一步）；停稳后阶段才是「收起」", () => {
    const { rerenderWith } = renderSessionSidebar();
    act(() => { rerenderWith({ sidebarCollapsed: true }); });
    expect(reported().stage).toBe("collapsing");
    expect(reported().width).toBe("var(--sidebar-width)"); // 第一步只淡出
    tick(50);
    expect(reported().width).toBe("var(--sidebar-width)");
    tick(50); // 淡出结束，开始滑
    expect(reported().width).toBe("var(--sidebar-rail-width)");
    expect(reported().stage).toBe("collapsing");
    tick(340);
    expect(reported().stage).toBe("collapsed");
    expect(reported().surface).toBe("sidebar");
  });

  it("LC-3 展开：开始滑回的那一步宽度就换回展开宽；停稳后阶段才是「展开」", () => {
    const { rerenderWith } = renderSessionSidebar({ sidebarCollapsed: true });
    expect(reported()).toEqual({ width: "var(--sidebar-rail-width)", surface: "sidebar", stage: "collapsed" });
    act(() => { rerenderWith({ sidebarCollapsed: false }); });
    expect(reported().stage).toBe("expanding");
    tick(50);
    expect(reported().width).toBe("var(--sidebar-rail-width)");
    tick(50);
    expect(reported().width).toBe("var(--sidebar-width)");
    expect(reported().stage).toBe("expanding");
    tick(340);
    expect(reported().stage).toBe("expanded");
  });

  it("LC-4 任务模式的侧栏报的是同一套", async () => {
    vi.useRealTimers(); // 渲染要等任务行画出来（轮询用真定时器）
    await renderTaskSidebar(invokeMock);
    expect(reported()).toEqual({ width: "var(--sidebar-width)", surface: "sidebar", stage: "expanded" });
  });
});

/**
 * 左栏还报「怎么收起」「怎么展开」，标题栏左区那一对按钮按的就是它们（useTitlebarLeftCollapse / useTitlebarLeftExpand）。
 * 收起、展开后的状态在页面那边（这里替身里的那个记录函数），标题栏只管把按下去这件事递过去。
 */
describe("左栏向标题栏报怎么收起、怎么展开", () => {
  const collapseCalls: boolean[] = [];
  /** 站在标题栏那边读：现在按下去会做什么。登记处是模块级的，单独渲染一个探针就读得到。 */
  function Probe() {
    const collapse = useTitlebarLeftCollapse();
    const expand = useTitlebarLeftExpand();
    return (
      <>
        <span data-probe-collapse={collapse ? "yes" : "no"} onClick={collapse ?? undefined} />
        <span data-probe-expand={expand ? "yes" : "no"} onClick={expand ?? undefined} />
      </>
    );
  }
  const probe = () => document.querySelector("[data-probe-collapse]") as HTMLElement;
  const expandProbe = () => document.querySelector("[data-probe-expand]") as HTMLElement;
  const mountProbe = () => render(<Probe />);
  /** 不会折叠的左栏（管理页那种）的替身：只报宽度、面、阶段。 */
  function PanelLeftColumn() {
    useTitlebarLeftColumn({ width: "13rem", surface: "panel", stage: "expanded" });
    return null;
  }

  beforeEach(() => {
    collapseCalls.length = 0;
  });

  it("LC-5 会话侧栏：标题栏那边读到一个收起动作，按下去就是把侧栏收起；侧栏卸载以后读不到", () => {
    const sidebar = renderSessionSidebar({ setSidebarCollapsed: (v) => collapseCalls.push(v) });
    const probeView = mountProbe();
    expect(probe().dataset.probeCollapse).toBe("yes");
    fireEvent.click(probe());
    expect(collapseCalls).toEqual([true]);
    sidebar.unmount();
    expect(probe().dataset.probeCollapse).toBe("no");
    probeView.unmount();
  });

  it("LC-6 任务侧栏报的是同一套：按下去是把它收起", async () => {
    vi.useRealTimers(); // 渲染要等任务行画出来（轮询用真定时器）
    const sidebar = await renderTaskSidebar(invokeMock, { onCollapsedChange: (v) => collapseCalls.push(v) });
    const probeView = mountProbe();
    expect(probe().dataset.probeCollapse).toBe("yes");
    fireEvent.click(probe());
    expect(collapseCalls).toEqual([true]);
    sidebar.unmount();
    expect(probe().dataset.probeCollapse).toBe("no");
    probeView.unmount();
  });

  it("LC-7 不会折叠的左栏（管理页那种）不报收起、展开动作：标题栏那边读不到、那两枚不画", () => {
    mountProbe();
    const panel = render(<PanelLeftColumn />);
    expect(probe().dataset.probeCollapse).toBe("no");
    expect(expandProbe().dataset.probeExpand).toBe("no");
    panel.unmount();
  });

  it("LC-8 展开那一枚：会话侧栏、任务侧栏报的都是「把它展开」（setSidebarCollapsed(false) / onCollapsedChange(false)）；侧栏卸载以后读不到", async () => {
    const sessions = renderSessionSidebar({ sidebarCollapsed: true, setSidebarCollapsed: (v) => collapseCalls.push(v) });
    const probeView = mountProbe();
    expect(expandProbe().dataset.probeExpand).toBe("yes");
    fireEvent.click(expandProbe());
    expect(collapseCalls).toEqual([false]);
    sessions.unmount();
    expect(expandProbe().dataset.probeExpand).toBe("no");
    probeView.unmount();

    vi.useRealTimers(); // 渲染要等任务行画出来（轮询用真定时器）
    const tasks = await renderTaskSidebar(invokeMock, { collapsed: true, onCollapsedChange: (v) => collapseCalls.push(v) });
    const probeView2 = mountProbe();
    expect(expandProbe().dataset.probeExpand).toBe("yes");
    fireEvent.click(expandProbe());
    expect(collapseCalls).toEqual([false, false]);
    tasks.unmount();
    expect(expandProbe().dataset.probeExpand).toBe("no");
    probeView2.unmount();
  });
});

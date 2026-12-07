/**
 * 窗框融合里「左栏报、标题栏跟」的那一半（v0.10.1 需求1 B2-2）：侧栏骨架把「我多宽、折叠走到哪一步」写在根元素上，
 * 标题栏照着同宽、同一步调地折叠。这里用真实的侧栏骨架 + 假定时器把折叠一步步拨，看根元素上写的东西对不对。
 */
import i18n from "@/i18n";
import { act } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSessionSidebar, renderTaskSidebar } from "@/components/sidebar/__fixtures__/render-sidebars";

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

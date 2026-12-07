/**
 * 右侧栏壳层状态（v0.10.0 装包后第三轮反馈：抽成公共右侧栏，收起为胶囊）。
 * 对应用例 tests/06-测试清单.md §十八 CU-Q2。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { clampPanelWidth } from "@/lib/panel-width";
import {
  closeSessionSidebar,
  collapseSessionSidebar,
  expandSessionSidebar,
  getSessionSidebarState,
  openSessionSidebar,
  registerSidebarRenderer,
  resetSessionSidebarForTest,
  sidebarPushWidth,
  sidebarRenderable,
  toggleSessionSidebar,
  updateSessionSidebarOccupant,
} from "./session-sidebar";

const attention = { id: "command-center.attention", titleKey: "commandCenter.attention.title", titleFallback: "需要你处理", badge: 3 };

describe("右侧栏壳层状态", () => {
  beforeEach(() => resetSessionSidebarForTest());

  it("打开 → 收起为胶囊（住户还在）→ 展开 → 关闭（清空）", () => {
    openSessionSidebar(attention);
    expect(getSessionSidebarState()).toMatchObject({ openId: attention.id, occupant: attention, collapsed: false });

    collapseSessionSidebar();
    expect(getSessionSidebarState()).toMatchObject({ openId: attention.id, collapsed: true });

    expandSessionSidebar();
    expect(getSessionSidebarState()).toMatchObject({ openId: attention.id, collapsed: false });

    closeSessionSidebar();
    expect(getSessionSidebarState()).toMatchObject({ openId: null, occupant: null, collapsed: false });
  });

  it("顶开主区的宽度：没有住户或收起为胶囊时为 0；展开时 = 钳制后的宽度（没拖过用默认比例 40%）", () => {
    expect(sidebarPushWidth(getSessionSidebarState(), 1000, 1600)).toBe(0);
    openSessionSidebar(attention);
    expect(sidebarPushWidth(getSessionSidebarState(), 1000, 1600)).toBe(clampPanelWidth(400, 1600));
    collapseSessionSidebar();
    expect(sidebarPushWidth(getSessionSidebarState(), 1000, 1600)).toBe(0);
    expandSessionSidebar();
    expect(sidebarPushWidth(getSessionSidebarState(), 1000, 1600)).toBe(clampPanelWidth(400, 1600));
  });

  it("同一个住户收起后再打开 = 展开；角标更新只对正开着的住户生效", () => {
    openSessionSidebar(attention);
    collapseSessionSidebar();
    openSessionSidebar(attention);
    expect(getSessionSidebarState().collapsed).toBe(false);

    updateSessionSidebarOccupant({ ...attention, badge: 5 });
    expect(getSessionSidebarState().occupant?.badge).toBe(5);
    updateSessionSidebarOccupant({ ...attention, id: "other", badge: 9 });
    expect(getSessionSidebarState().occupant?.badge).toBe(5);
  });

  it("谁能画外壳：登记了才算；注销就不算；可以不算某一层；用例之间不串", () => {
    expect(sidebarRenderable(null)).toBe(false);
    expect(sidebarRenderable("x")).toBe(false);
    const off = registerSidebarRenderer("a", (id) => id === "x");
    expect(sidebarRenderable("x")).toBe(true);
    expect(sidebarRenderable("y")).toBe(false);
    // 同一个住户另一层也能画：只看别的层时——只剩 a 一层就不算
    expect(sidebarRenderable("x", "a")).toBe(false);
    const offB = registerSidebarRenderer("b", (id) => id === "x" || id === "z");
    expect(sidebarRenderable("x", "a")).toBe(true);
    expect(sidebarRenderable("z", "b")).toBe(false);
    off();
    expect(sidebarRenderable("x")).toBe(true);
    offB();
    expect(sidebarRenderable("x")).toBe(false);
    const off2 = registerSidebarRenderer("c", (id) => id === "x");
    resetSessionSidebarForTest();
    expect(sidebarRenderable("x")).toBe(false);
    off2();
  });

  it("toggle：开着就收起，收起着就展开", () => {
    toggleSessionSidebar(attention);
    toggleSessionSidebar(attention);
    expect(getSessionSidebarState().collapsed).toBe(true);
    toggleSessionSidebar(attention);
    expect(getSessionSidebarState().collapsed).toBe(false);
  });

  it("面板是谁弹开的记在状态里（v0.10.1 需求1 B1-4）：插件请求展开的记「自己弹开的」；收起 / 展开不变；人再点开同一个面板改回「人打开的」；关闭清掉", () => {
    openSessionSidebar(attention, { requested: true });
    expect(getSessionSidebarState().requested).toBe(true);
    collapseSessionSidebar();
    expandSessionSidebar();
    expect(getSessionSidebarState().requested).toBe(true);
    // 同一个住户正开着，人又从能力中心点了一次：算人打开的
    openSessionSidebar(attention);
    expect(getSessionSidebarState().requested).toBe(false);
    openSessionSidebar(attention, { requested: true });
    closeSessionSidebar();
    expect(getSessionSidebarState().requested).toBe(false);
    openSessionSidebar(attention);
    expect(getSessionSidebarState().requested).toBe(false);
  });
});

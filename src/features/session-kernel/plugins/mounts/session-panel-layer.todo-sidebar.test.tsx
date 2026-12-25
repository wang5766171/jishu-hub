/**
 * 双挂载插件的激活路由（v0.10.3 需求13 批次04）——待办：悬浮卡片（dock，
 * floatOnly）+ 子代理过程侧栏（sidebar-panel）。
 *
 * 用户裁决（2026-12-24 原话「点子智能体查看是参考产物中心的逻辑，实现
 * 侧边栏查看」）：点子代理把过程视图开到右侧侧栏（openPanel 带
 * target:"sidebar"，照产物中心开文件预览的路）；「回到待办」只收侧栏。
 *
 * - T1  ctx.openPanel 带 target:"sidebar" → 右侧栏开的是本插件、requested
 *       记 true；**悬浮卡片不被收**（keepId：卡片是「回到待办」的落点）。
 * - T2  不带 target 的激活（能力中心 / 自动展开）→ 开悬浮卡片、侧栏收
 *       （双挂载插件的默认激活是卡片，不是侧栏）。
 * - T3  ctx.closePanel 带 target:"sidebar" → 只收侧栏，卡片还在。
 * - T4  能力中心清单只列一条「待办」（侧栏挂载不单列）；点它开悬浮卡片。
 * - T5  开过程侧栏时别的悬浮面板与小牌照旧清（跨插件单选互斥不破），
 *       只有本插件的卡片留下。
 *
 * 待办插件用真实声明（两个挂载的 Component 换成探针——测的是路由与挂载
 * 声明，不是面板内容；面板内容在 todo-board-subagent.test.tsx）。
 */
import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext } from "../types";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => null) }));
vi.mock("@/components/dev/dev-log-center", () => ({ DevLogPanel: () => null }));

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";
import { todoBoardPlugin } from "../builtin/todo-board";
import { requestPanelActivation, requestPanelClose } from "../../shell/panel-activation";
import {
  getSessionSidebarState,
  resetSessionSidebarForTest,
} from "../../shell/session-sidebar";
import { setPluginConfigForTest } from "../config-plane";

const TODO_ID = todoBoardPlugin.id;
const OTHER_ID = "test.float-memo";

function Probe() {
  return <div data-testid="probe">面板在</div>;
}

/** 别的悬浮面板（非 floatOnly）：开侧栏时它的账要被清（T5）。 */
const OTHER_FLOAT = {
  id: OTHER_ID,
  displayNameKey: "",
  displayNameFallback: "便签",
  descriptionKey: "",
  descriptionFallback: "",
  source: "builtin",
  mounts: [
    { kind: "dock-panel", titleKey: "", titleFallback: "便签", defaultSlot: "float", Component: Probe },
  ],
} as unknown as (typeof plugins)[number];

plugins.push(
  {
    ...todoBoardPlugin,
    // 两个挂载换探针：真实声明（float + floatOnly + sidebar-panel）保留——测路由与挂载声明。
    mounts: [
      { ...todoBoardPlugin.mounts[0], Component: Probe },
      { ...todoBoardPlugin.mounts[1], Component: Probe },
    ],
  },
  OTHER_FLOAT,
);

const ctxWith = (sessionId: string | null = "s1"): SessionKernelContext =>
  ({
    sessionId,
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: () => () => {} },
  }) as unknown as SessionKernelContext;

const hubButton = () => document.querySelector("[data-session-hub-button]") as HTMLElement;
const hubEntry = (id: string) =>
  document.querySelector(`[data-session-hub-entry="${id}"]`) as HTMLElement | null;
const todoFrame = () => document.querySelector(`[data-panel-id="${TODO_ID}"]`);

describe("双挂载插件的激活路由（需求13 批次04）", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSessionSidebarForTest();
    setPluginConfigForTest({}, TODO_ID);
  });

  it("T1 openPanel 带 target:\"sidebar\"：侧栏开本插件、requested=true；悬浮卡片不被收", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    requestPanelActivation(TODO_ID);
    await waitFor(() => expect(todoFrame()).toBeTruthy());
    expect(getSessionSidebarState().openId).toBeNull();

    // 卡片点子代理：openPanel(target:"sidebar") —— 侧栏开、卡片留
    requestPanelActivation(TODO_ID, "sidebar");
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(TODO_ID));
    expect(getSessionSidebarState().requested).toBe(true);
    // 悬浮卡片保留（代定 E(需求13)-9：卡片是「回到待办」的落点）
    expect(todoFrame()).toBeTruthy();
    expect(todoFrame()!.getAttribute("data-panel-slot")).toBe("float");
  });

  it("T2 不带 target 的激活（能力中心/自动展开）：开悬浮卡片、侧栏收（默认激活是卡片不是侧栏）", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    requestPanelActivation(TODO_ID, "sidebar");
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(TODO_ID));

    // 能力中心点「待办」同一路：不带 target
    requestPanelActivation(TODO_ID);
    await waitFor(() => expect(getSessionSidebarState().openId).toBeNull());
    expect(todoFrame()).toBeTruthy();
    expect(todoFrame()!.getAttribute("data-panel-slot")).toBe("float");
    expect(todoFrame()!.getAttribute("data-panel-id")).toBe(TODO_ID);
  });

  it("T3 closePanel 带 target:\"sidebar\"：只收侧栏，卡片还在（「回到待办」）", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    requestPanelActivation(TODO_ID);
    await waitFor(() => expect(todoFrame()).toBeTruthy());
    requestPanelActivation(TODO_ID, "sidebar");
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(TODO_ID));

    requestPanelClose("sidebar");
    await waitFor(() => expect(getSessionSidebarState().openId).toBeNull());
    expect(todoFrame()).toBeTruthy();
  });

  it("T4 能力中心清单只列一条「待办」（侧栏挂载不单列）；点它开悬浮卡片", async () => {
    const view = render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    // 展开卡片（非 target）后收起再开清单——走 hub 的真实点击路
    requestPanelActivation(TODO_ID);
    await waitFor(() => expect(todoFrame()).toBeTruthy());
    fireEvent.click(hubButton()); // 有展开 → 收起（图标复位）
    fireEvent.click(hubButton()); // 无展开 → 弹清单

    await waitFor(() => expect(hubEntry(TODO_ID)).toBeTruthy());
    // 双挂载插件的 sidebar 挂载不在能力中心单列（代定 E(需求13)-10）
    expect(
      view.container.querySelectorAll(`[data-session-hub-entry="${TODO_ID}"]`),
    ).toHaveLength(1);
    // 其它面板照常在清单里（探针插件有一条）
    expect(hubEntry(OTHER_ID)).toBeTruthy();

    fireEvent.click(hubEntry(TODO_ID)!);
    await waitFor(() => expect(getSessionSidebarState().openId).toBeNull());
    await waitFor(() => expect(todoFrame()).toBeTruthy());
    expect(todoFrame()!.getAttribute("data-panel-slot")).toBe("float");
  });

  it("T5 开过程侧栏时别的悬浮面板与小牌照旧清，只有本插件卡片留下", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    // 另一个悬浮面板展开 + 缩成小牌（胶囊）
    requestPanelActivation(OTHER_ID);
    await waitFor(() =>
      expect(document.querySelector(`[data-panel-id="${OTHER_ID}"]`)).toBeTruthy(),
    );
    fireEvent.click(document.querySelector(`[data-panel-id="${OTHER_ID}"] [title="收起为胶囊"]`)!);
    await waitFor(() =>
      expect(document.querySelector(`[data-panel-id="${OTHER_ID}"]`)).toBeNull(),
    );
    // 便签小牌在（胶囊按钮）
    expect(document.querySelector(`[data-session-hub] button[title*="便签"]`)).toBeTruthy();

    // 开待办卡片 → 再开它的过程侧栏：便签小牌被清（单选互斥跨插件照旧），待办卡片保留
    requestPanelActivation(TODO_ID);
    await waitFor(() => expect(todoFrame()).toBeTruthy());
    requestPanelActivation(TODO_ID, "sidebar");
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(TODO_ID));
    expect(document.querySelector(`[data-session-hub] button[title*="便签"]`)).toBeNull();
    expect(todoFrame()).toBeTruthy();
  });

  it("T6（批次05）点在右侧侧栏里（如过程侧栏的「回到待办」）不算「点外面」：悬浮卡片不缩成胶囊；侧栏外照旧缩", async () => {
    // 非最大化窗口（jsdom 的 screen 是 0×0，不覆盖 isWindowMaximized 恒真、「点外面」分支走不到）。
    Object.defineProperty(window, "screen", { value: { width: 1920, height: 1080 }, configurable: true });
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    requestPanelActivation(TODO_ID);
    await waitFor(() => expect(todoFrame()).toBeTruthy());
    requestPanelActivation(TODO_ID, "sidebar");
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(TODO_ID));
    // 公共右侧栏不在本层里（SessionSidebarLayer 渲染）：造一个带同样根标记的侧栏，里面一枚「回到待办」。
    const sidebar = document.createElement("aside");
    sidebar.setAttribute("data-right-sidebar", "");
    const back = document.createElement("button");
    back.setAttribute("data-subagent-back", "");
    back.textContent = "回到待办";
    sidebar.appendChild(back);
    document.body.appendChild(sidebar);
    try {
      fireEvent.pointerDown(back);
      // 卡片是「回到待办」的落点：这一击不能把它缩成胶囊（修前真机：缩成了小牌）。
      expect(todoFrame()).toBeTruthy();
      expect(document.querySelector('[data-session-hub] button[title="展开待办"]')).toBeNull();
      // 侧栏外真正的「外面」照旧缩（非最大化窗口点外面 = 缩小，需求13 五轮裁决不变）。
      fireEvent.pointerDown(document.body);
      await waitFor(() => expect(todoFrame()).toBeNull());
      expect(document.querySelector('[data-session-hub] button[title="展开待办"]')).toBeTruthy();
    } finally {
      sidebar.remove();
    }
  });
});
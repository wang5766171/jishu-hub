/**
 * 停靠面板让位范围（v0.10.3 需求13 批次02 反馈：停靠时消息列与输入框列错位）。
 *
 * 让位变量的作用域决定会话区里谁能读到它——此前只写在面板层的直接父级上，
 * 会话页里只有消息滚动容器消费它；输入框外壳在作用域外也没消费，停靠右缘时
 * 消息列让了 340px、输入列没让，两列的居中盒底数不同（同一个 max(820px,70%)
 * 算出不同宽）→ 错位。修法：让位写在带 data-session-dock-scope 标记的最近
 * 祖先（会话页的会话列声明这个标记，它是消息列与输入列的共同祖先），消费侧
 * 两列读同一份变量；未带标记的嵌入方回落直接父级（原行为）。
 *
 * - V1  停靠右缘面板展开：让位写在共同祖先上（改前：写在直接父级，祖先上是空 → 红）
 * - V2  停靠左缘面板展开：左缘让位对称写在共同祖先上
 * - V3  只开悬浮面板：不让位（两个变量 0px——悬浮盖在会话区上不动消息，既有口径）
 * - V4  未带标记的嵌入方：让位回落写在面板层直接父级（原行为不破）
 * - V5  停靠面板收起为胶囊：让位归零（消息列恢复原宽）；再展开恢复
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";
import { SessionDataHub } from "../../kernel/data-hub";
import { EDGE_PANEL_WIDTH } from "../../shell/dock-layout";

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";

const DOCK_RIGHT_ID = "test.dock-right";
const DOCK_LEFT_ID = "test.dock-left";
const FLOAT_ID = "test.float-note";

function Probe() {
  return <div data-testid="probe">面板在</div>;
}

function dockPlugin(id: string, slot: "left" | "right"): SessionPluginDescriptor {
  return {
    id,
    displayNameKey: "",
    displayNameFallback: id,
    descriptionKey: "",
    descriptionFallback: "",
    source: "builtin",
    mounts: [{ kind: "dock-panel", titleKey: "", titleFallback: id, defaultSlot: slot, Component: Probe }],
  } as unknown as SessionPluginDescriptor;
}

function floatPlugin(id: string): SessionPluginDescriptor {
  return {
    id,
    displayNameKey: "",
    displayNameFallback: id,
    descriptionKey: "",
    descriptionFallback: "",
    source: "builtin",
    mounts: [{ kind: "dock-panel", titleKey: "", titleFallback: id, defaultSlot: "float", Component: Probe }],
  } as unknown as SessionPluginDescriptor;
}

function makeCtx(hub: SessionDataHub): SessionKernelContext {
  return {
    sessionId: "s1",
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: (cb: (msgs: HubMsg[]) => void) => hub.subscribeMessages(cb as never) },
  } as unknown as SessionKernelContext;
}
type HubMsg = Parameters<Parameters<SessionDataHub["subscribeMessages"]>[0]>[0][number];

/** 非最大化窗口（jsdom 的 screen 是 0×0，不覆盖 isWindowMaximized 恒真）。 */
function setNonMaximizedWindow(): void {
  Object.defineProperty(window, "screen", { value: { width: 1920, height: 1080 }, configurable: true });
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
}

/** 经插件的「自动打开面板」跨层信号展开（DOM 事件桥，插件运行时的现成通道）。 */
function openPanel(id: string): void {
  fireEvent(window, new CustomEvent("jishu:open-panel", { detail: { id } }));
}

const dockVarOf = (el: Element | null, name: string): string =>
  (el as HTMLElement | null)?.style.getPropertyValue(name) ?? "";

/** 会话页的真实嵌套：会话列（带 data-session-dock-scope 标记）> 面板层宿主 > 面板层。 */
function renderInScope(hub: SessionDataHub) {
  return render(<div data-session-dock-scope=""><div><SessionPanelLayer ctx={makeCtx(hub)} /></div></div>);
}

describe("停靠面板让位范围（需求13 批次02）", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setNonMaximizedWindow();
    plugins.length = 0;
    plugins.push(dockPlugin(DOCK_RIGHT_ID, "right"), dockPlugin(DOCK_LEFT_ID, "left"), floatPlugin(FLOAT_ID));
  });

  it("V1 停靠右缘面板展开：让位写在消息列与输入列共同的祖先上", () => {
    const hub = new SessionDataHub();
    renderInScope(hub);
    const scope = document.querySelector("[data-session-dock-scope]")!;

    openPanel(DOCK_RIGHT_ID);
    expect(screen.getByTestId("probe")).toBeTruthy();

    expect(
      dockVarOf(scope, "--jishu-panel-dock-right"),
      "让位变量应写在会话列（data-session-dock-scope）上——输入框外壳也在这份祖先下面，两列才读得到同一份宽度",
    ).toBe(`${EDGE_PANEL_WIDTH}px`);
  });

  it("V2 停靠左缘面板展开：左缘让位对称写在共同祖先上", () => {
    const hub = new SessionDataHub();
    renderInScope(hub);
    const scope = document.querySelector("[data-session-dock-scope]")!;

    openPanel(DOCK_LEFT_ID);
    expect(screen.getByTestId("probe")).toBeTruthy();

    expect(dockVarOf(scope, "--jishu-panel-dock-left")).toBe(`${EDGE_PANEL_WIDTH}px`);
    expect(dockVarOf(scope, "--jishu-panel-dock-right")).toBe("0px");
  });

  it("V3 只开悬浮面板：不让位（悬浮盖在会话区上不动消息）", () => {
    const hub = new SessionDataHub();
    renderInScope(hub);
    const scope = document.querySelector("[data-session-dock-scope]")!;

    openPanel(FLOAT_ID);
    expect(screen.getByTestId("probe")).toBeTruthy();

    expect(dockVarOf(scope, "--jishu-panel-dock-right")).toBe("0px");
    expect(dockVarOf(scope, "--jishu-panel-dock-left")).toBe("0px");
  });

  it("V4 未带标记的嵌入方：让位回落写在面板层直接父级（原行为）", () => {
    const hub = new SessionDataHub();
    render(<div data-avoid-host=""><SessionPanelLayer ctx={makeCtx(hub)} /></div>);

    openPanel(DOCK_RIGHT_ID);
    expect(screen.getByTestId("probe")).toBeTruthy();

    const host = document.querySelector("[data-avoid-host]")!;
    expect(dockVarOf(host, "--jishu-panel-dock-right")).toBe(`${EDGE_PANEL_WIDTH}px`);
  });

  it("V5 停靠面板收起为胶囊：让位归零；再展开恢复", () => {
    const hub = new SessionDataHub();
    renderInScope(hub);
    const scope = document.querySelector("[data-session-dock-scope]")!;

    openPanel(DOCK_RIGHT_ID);
    expect(screen.getByTestId("probe")).toBeTruthy();
    expect(dockVarOf(scope, "--jishu-panel-dock-right")).toBe(`${EDGE_PANEL_WIDTH}px`);

    fireEvent.click(screen.getByTitle("收起为胶囊"));
    expect(screen.queryByTestId("probe")).toBeNull();
    expect(dockVarOf(scope, "--jishu-panel-dock-right")).toBe("0px");

    openPanel(DOCK_RIGHT_ID);
    expect(screen.getByTestId("probe")).toBeTruthy();
    expect(dockVarOf(scope, "--jishu-panel-dock-right")).toBe(`${EDGE_PANEL_WIDTH}px`);
  });
});

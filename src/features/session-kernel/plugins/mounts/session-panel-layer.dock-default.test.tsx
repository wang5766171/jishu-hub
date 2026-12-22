/**
 * 面板默认停靠与点外行为（v0.10.3 需求13 批次01 §1.4，确认58；01 核查 6）。
 *
 * - D1  待办面板无布局记录时自动打开落在**右缘停靠**（默认停靠右边侧边栏，
 *       不再默认悬浮右上角）；想拖出去悬浮照旧（标题栏拖拽是 dock 既有能力）。
 * - D2  非最大化窗口点击面板外：**停靠面板不缩成胶囊**（侧边栏是停住的；
 *       此前 v0.9.5 需求13 六轮「统一缩小为胶囊不分槽位」按本需求改回——
 *       停靠槽豁免，只有 float 悬浮窗缩小）。
 * - D3  非最大化窗口点击面板外：悬浮面板照旧缩成胶囊（悬浮形态不变）。
 * - D4  进入全屏自动展开最近面板照旧（验收 #10「别弄丢」），展开落在右缘停靠。
 *
 * D4 需要替身 Tauri 窗口（fullscreen effect 只在 __TAURI_INTERNALS__ 存在时
 * 挂监听）；其余用例不设该标记，effect 早退。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";
import { SessionDataHub } from "../../kernel/data-hub";

const plugins = vi.hoisted(() => [] as unknown[]);
const tauriState = vi.hoisted(() => ({ fullscreen: false, resizeCb: null as null | (() => void) }));
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isFullscreen: async () => tauriState.fullscreen,
    onResized: async (cb: () => void) => {
      tauriState.resizeCb = cb;
      return () => {};
    },
  }),
}));

import { SessionPanelLayer } from "./session-panel-layer";
import { dockPanelsOf } from "../types";
import { todoBoardPlugin } from "../builtin/todo-board";

const TODO_ID = "test.dock-todo";
const MEMO_ID = "test.float-memo";

/** D1 用真实待办面板的声明槽位造替身——测的是「无记录时自动打开落到
 * 待办面板声明的默认槽位」，声明改了这条才跟着变。 */
const TODO_DEFAULT_SLOT = dockPanelsOf(todoBoardPlugin)[0]!.defaultSlot;

function Probe() {
  return <div data-testid="probe">面板在</div>;
}

const DOCK_TODO = {
  id: TODO_ID,
  displayNameKey: "",
  displayNameFallback: "待办",
  descriptionKey: "",
  descriptionFallback: "",
  source: "builtin",
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "",
      titleFallback: "待办",
      defaultSlot: TODO_DEFAULT_SLOT,
      Component: Probe,
      autoOpenOn: { tool: "todo", inputContains: { action: "create" } },
    },
  ],
} as unknown as SessionPluginDescriptor;

const FLOAT_MEMO = {
  id: MEMO_ID,
  displayNameKey: "",
  displayNameFallback: "便签",
  descriptionKey: "",
  descriptionFallback: "",
  source: "builtin",
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "",
      titleFallback: "便签",
      defaultSlot: "float",
      Component: Probe,
      autoOpenOn: { tool: "memo", inputContains: { action: "write" } },
    },
  ],
} as unknown as SessionPluginDescriptor;

type HubMsg = Parameters<Parameters<SessionDataHub["subscribeMessages"]>[0]>[0][number];

const userText = (text: string): HubMsg =>
  ({ role: "user", blocks: [{ type: "text", text }] }) as unknown as HubMsg;
const toolCall = (id: string, tool: string): HubMsg =>
  ({
    role: "assistant",
    blocks: [{ type: "tool_use", id, text: tool, input: { action: tool === "todo" ? "create" : "write" } }],
  }) as unknown as HubMsg;

function makeCtx(hub: SessionDataHub): SessionKernelContext {
  return {
    sessionId: "s1",
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: (cb: (msgs: HubMsg[]) => void) => hub.subscribeMessages(cb as never) },
  } as unknown as SessionKernelContext;
}

/** 非最大化窗口：1024×768 视口对 1920×1080 屏（jsdom 的 screen 是 0×0，
 * 不覆盖的话 isWindowMaximized 恒真，「点击外部」分支走不到）。 */
function setNonMaximizedWindow(): void {
  Object.defineProperty(window, "screen", { value: { width: 1920, height: 1080 }, configurable: true });
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
}

/** 真机节拍：消息先种进快照 → ctx 重建（层重订阅回放）→ publish 一遍。 */
function openViaToolTrigger(
  view: ReturnType<typeof render>,
  hub: SessionDataHub,
  msgs: HubMsg[],
): void {
  hub.seed({ messages: msgs as never });
  view.rerender(<SessionPanelLayer ctx={makeCtx(hub)} />);
  hub.publishMessages(msgs as never);
}

describe("面板默认停靠与点外行为（需求13 §1.4）", () => {
  beforeAll(() => {
    plugins.push(DOCK_TODO, FLOAT_MEMO);
  });

  beforeEach(() => {
    window.localStorage.clear();
    setNonMaximizedWindow();
  });

  it("D1 无布局记录时自动打开落在待办面板声明的默认槽位（应停靠右边侧边栏）", () => {
    const hub = new SessionDataHub();
    const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    openViaToolTrigger(view, hub, [userText("q"), toolCall("t1", "todo")]);
    const frame = document.querySelector(`[data-panel-id="${TODO_ID}"]`);
    expect(frame).toBeTruthy();
    // 确认58：默认停在右边侧边栏（不再默认悬浮右上角）
    expect(frame!.getAttribute("data-panel-slot")).toBe("right");
  });

  it("D2 非最大化点击面板外：停靠面板不缩成胶囊（侧边栏是停住的）", () => {
    const hub = new SessionDataHub();
    const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    openViaToolTrigger(view, hub, [userText("q"), toolCall("t1", "todo")]);
    expect(screen.getByTestId("probe")).toBeTruthy();

    fireEvent.pointerDown(document.body);
    const frame = document.querySelector(`[data-panel-id="${TODO_ID}"]`);
    expect(frame, "停靠面板点外面应保持展开").toBeTruthy();
    expect(frame!.getAttribute("data-panel-slot")).toBe("right");
    expect(screen.getByTestId("probe")).toBeTruthy();
  });

  it("D3 非最大化点击面板外：悬浮面板照旧缩成胶囊（悬浮形态不变）", () => {
    const hub = new SessionDataHub();
    const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    openViaToolTrigger(view, hub, [userText("q"), toolCall("m1", "memo")]);
    expect(screen.getByTestId("probe")).toBeTruthy();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("probe")).toBeNull();
    // 缩成胶囊：能力中心旁的小牌（fallback 信息缩略 = 标题）
    expect(screen.getByText("便签")).toBeTruthy();
  });

  it("D4 进入全屏自动展开最近面板照旧（#10），展开落右缘停靠", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      const hub = new SessionDataHub();
      const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);
      openViaToolTrigger(view, hub, [userText("q"), toolCall("t1", "todo")]);
      expect(screen.getByTestId("probe")).toBeTruthy();

      // 用户收起
      fireEvent.click(screen.getByTitle("收起为胶囊"));
      expect(screen.queryByTestId("probe")).toBeNull();

      // 窗口进全屏（Tauri onResized 回调 → sync）
      tauriState.fullscreen = true;
      tauriState.resizeCb?.();
      expect(await screen.findByTestId("probe")).toBeTruthy();
      const frame = document.querySelector(`[data-panel-id="${TODO_ID}"]`);
      expect(frame!.getAttribute("data-panel-slot")).toBe("right");
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      tauriState.fullscreen = false;
    }
  });
});

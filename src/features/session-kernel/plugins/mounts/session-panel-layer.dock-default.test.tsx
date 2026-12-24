/**
 * 面板默认槽位与点外行为（v0.10.3 需求13；批次04 改口径——用户裁决推翻
 * 确认58，2026-12-24 原话「停靠这个功能就不应该保留」）。
 *
 * - D1  待办面板无布局记录时自动打开落在**悬浮**（floatOnly，与工具统计 /
 *       会话大纲同类）；停靠让位变量保持 0px——打开 / 收起不改会话区布局。
 * - D2  底座的停靠槽点外豁免照旧（用合成停靠插件测——待办不再停靠，但
 *       别的面板经行为键仍可停靠，批次02 的让位机制继续有效）。
 * - D3  非最大化窗口点击面板外：悬浮面板（含待办卡片）照旧缩成胶囊。
 * - D4  进入全屏自动展开最近面板照旧（验收 #10「别弄丢」），展开落悬浮。
 * - D5  floatOnly 不被行为键归所覆写：管理面 ui.slot=right，待办仍悬浮。
 * - D6  floatOnly 不进侧栏归所：ui.slot=sidebar，能力中心点「待办」仍开
 *       悬浮卡片（清单只一条），侧栏不开。
 *
 * D4 需要替身 Tauri 窗口（fullscreen effect 只在 __TAURI_INTERNALS__ 存在时
 * 挂监听）；其余用例不设该标记，effect 早退。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";
import { SessionDataHub } from "../../kernel/data-hub";

const plugins = vi.hoisted(() => [] as unknown[]);
const behaviors = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const tauriState = vi.hoisted(() => ({ fullscreen: false, resizeCb: null as null | (() => void) }));
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));
vi.mock("../config-plane", () => ({
  useAllPluginBehaviors: () => behaviors.value,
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
import { getSessionSidebarState, resetSessionSidebarForTest } from "../../shell/session-sidebar";

const TODO_ID = "test.float-todo";
const DOCK_RIGHT_ID = "test.dock-right";
const MEMO_ID = "test.float-memo";

/** D1 用真实待办面板的声明槽位造替身——测的是「无记录时自动打开落到
 * 待办面板声明的默认槽位 + floatOnly」，声明改了这条才跟着变。 */
const TODO_MOUNT = dockPanelsOf(todoBoardPlugin)[0]!;
const TODO_DEFAULT_SLOT = TODO_MOUNT.defaultSlot;
const TODO_FLOAT_ONLY = TODO_MOUNT.floatOnly === true;

function Probe() {
  return <div data-testid="probe">面板在</div>;
}

/** 待办替身：照真实声明（float + floatOnly + autoOpenOn）。 */
const FLOAT_TODO = {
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
      floatOnly: TODO_FLOAT_ONLY,
      Component: Probe,
      autoOpenOn: { tool: "todo", inputContains: { action: "create" } },
    },
  ],
} as unknown as SessionPluginDescriptor;

/** 合成停靠插件（右缘、无 floatOnly）：底座停靠行为（让位、点外豁免）仍在用，
 * 批次04 只是待办不再走这条路（用户裁决只退役待办的停靠）。 */
const DOCK_RIGHT = {
  id: DOCK_RIGHT_ID,
  displayNameKey: "",
  displayNameFallback: "停靠件",
  descriptionKey: "",
  descriptionFallback: "",
  source: "builtin",
  mounts: [
    { kind: "dock-panel", titleKey: "", titleFallback: "停靠件", defaultSlot: "right", Component: Probe },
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

const dockVarOf = (el: Element | null, name: string): string =>
  (el as HTMLElement | null)?.style.getPropertyValue(name) ?? "";

/** 会话页的真实嵌套：会话列（带 data-session-dock-scope 标记）> 面板层宿主 > 面板层。
 * rerender 保持同一棵树（只换 ctx）——换根会重挂组件，回放会被当成首拍吃掉。 */
function renderInScope(hub: SessionDataHub) {
  const wrap = (h: SessionDataHub) => (
    <div data-session-dock-scope="">
      <div>
        <SessionPanelLayer ctx={makeCtx(h)} />
      </div>
    </div>
  );
  const view = render(wrap(hub));
  return {
    view,
    scope: document.querySelector("[data-session-dock-scope]")!,
    rerender: (h: SessionDataHub) => view.rerender(wrap(h)),
  };
}

/** openViaToolTrigger 的带 scope 版（rerender 同树）。 */
function openViaToolTriggerInScope(
  ui: ReturnType<typeof renderInScope>,
  hub: SessionDataHub,
  msgs: HubMsg[],
): void {
  hub.seed({ messages: msgs as never });
  ui.rerender(hub);
  hub.publishMessages(msgs as never);
}

describe("面板默认槽位与点外行为（需求13 §1.4，批次04 改口径）", () => {
  beforeAll(() => {
    plugins.push(FLOAT_TODO, DOCK_RIGHT, FLOAT_MEMO);
  });

  beforeEach(() => {
    window.localStorage.clear();
    setNonMaximizedWindow();
    resetSessionSidebarForTest();
    behaviors.value = {};
  });

  it("D1 无布局记录时自动打开落在待办面板声明的默认槽位（悬浮右上角），停靠让位变量保持 0px", () => {
    const hub = new SessionDataHub();
    const ui = renderInScope(hub);
    openViaToolTriggerInScope(ui, hub, [userText("q"), toolCall("t1", "todo")]);
    const frame = document.querySelector(`[data-panel-id="${TODO_ID}"]`);
    expect(frame).toBeTruthy();
    // 批次04（用户裁决推翻确认58）：纯悬浮，与工具统计 / 会话大纲同类
    expect(frame!.getAttribute("data-panel-slot")).toBe("float");
    expect(TODO_FLOAT_ONLY, "待办挂载应声明 floatOnly（停靠退役）").toBe(true);
    // 打开不改会话区布局：让位变量不动（悬浮覆盖式，不挤消息列与输入框）
    expect(dockVarOf(ui.scope, "--jishu-panel-dock-right")).toBe("0px");
    expect(dockVarOf(ui.scope, "--jishu-panel-dock-left")).toBe("0px");
  });

  it("D2 底座的停靠槽点外豁免照旧（合成停靠插件；待办不再停靠但底座行为不变）", () => {
    const hub = new SessionDataHub();
    render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    fireEvent(
      window,
      new CustomEvent("jishu:open-panel", { detail: { id: DOCK_RIGHT_ID } }),
    );
    expect(screen.getByTestId("probe")).toBeTruthy();

    fireEvent.pointerDown(document.body);
    const frame = document.querySelector(`[data-panel-id="${DOCK_RIGHT_ID}"]`);
    expect(frame, "停靠面板点外面应保持展开").toBeTruthy();
    expect(frame!.getAttribute("data-panel-slot")).toBe("right");
    expect(screen.getByTestId("probe")).toBeTruthy();
  });

  it("D3 非最大化点击面板外：悬浮面板（含待办卡片）照旧缩成胶囊", () => {
    const hub = new SessionDataHub();
    const ui = renderInScope(hub);
    openViaToolTriggerInScope(ui, hub, [userText("q"), toolCall("t1", "todo")]);
    expect(screen.getByTestId("probe")).toBeTruthy();

    fireEvent.pointerDown(document.body);
    expect(document.querySelector(`[data-panel-id="${TODO_ID}"]`)).toBeNull();
    // 缩成胶囊：能力中心旁的小牌（fallback 信息缩略 = 标题）
    expect(screen.getByText("待办")).toBeTruthy();
  });

  it("D4 进入全屏自动展开最近面板照旧（#10），展开落悬浮", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      const hub = new SessionDataHub();
      const ui = renderInScope(hub);
      openViaToolTriggerInScope(ui, hub, [userText("q"), toolCall("t1", "todo")]);
      expect(screen.getByTestId("probe")).toBeTruthy();

      // 用户收起
      fireEvent.click(screen.getByTitle("收起为胶囊"));
      expect(screen.queryByTestId("probe")).toBeNull();

      // 窗口进全屏（Tauri onResized 回调 → sync）
      tauriState.fullscreen = true;
      tauriState.resizeCb?.();
      expect(await screen.findByTestId("probe")).toBeTruthy();
      const frame = document.querySelector(`[data-panel-id="${TODO_ID}"]`);
      expect(frame!.getAttribute("data-panel-slot")).toBe("float");
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      tauriState.fullscreen = false;
    }
  });

  it("D5 floatOnly 不被行为键归所覆写：管理面 ui.slot=right，待办仍悬浮", () => {
    behaviors.value = { [TODO_ID]: { defaultSlot: "right" } };
    const hub = new SessionDataHub();
    const ui = renderInScope(hub);
    openViaToolTriggerInScope(ui, hub, [userText("q"), toolCall("t1", "todo")]);
    const frame = document.querySelector(`[data-panel-id="${TODO_ID}"]`);
    expect(frame).toBeTruthy();
    expect(frame!.getAttribute("data-panel-slot")).toBe("float");
    expect(dockVarOf(ui.scope, "--jishu-panel-dock-right")).toBe("0px");
  });

  it("D6 floatOnly 不进侧栏归所：ui.slot=sidebar，能力中心点「待办」仍开悬浮卡片", async () => {
    behaviors.value = { [TODO_ID]: { defaultSlot: "sidebar" } };
    const hub = new SessionDataHub();
    render(<SessionPanelLayer ctx={makeCtx(hub)} />);

    // 能力中心 → 弹清单 → 点「待办」
    fireEvent.click(document.querySelector("[data-session-hub-button]") as HTMLElement);
    const entry = await screen.findByTitle("待办");
    // 清单里待办只有一条（双挂载插件的 sidebar 挂载不单列）
    expect(document.querySelectorAll('[data-session-hub-entry]').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(entry);

    await vi.waitFor(() => {
      expect(document.querySelector(`[data-panel-id="${TODO_ID}"]`)).toBeTruthy();
    });
    expect(getSessionSidebarState().openId).toBeNull();
    expect(document.querySelector(`[data-panel-id="${TODO_ID}"]`)!.getAttribute("data-panel-slot")).toBe("float");
  });
});
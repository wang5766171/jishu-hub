/**
 * 任务步骤面板展开后不挤会话（v0.10.0 用户实测反馈轮）。
 *
 * 用户原话：「任务弹窗会导致会话消息整体左移，这不对，参考其他弹窗都没有这个问题」。
 * 面板宿主（SessionPanelLayer）对「贴边停靠」的面板会往会话区容器写避让宽度
 * （--jishu-panel-dock-left / right），消息滚动容器据此收缩。这里用任务步骤面板的
 * 真实声明（只把内容件换成探针）走一遍「请求展开」，守住两件事：
 * 面板是悬浮窗；会话区容器上的避让宽度是 0。
 * 另守一条：旧版本（v3 布局记录）按旧默认写入的「贴边停靠」记录不能再把它拉回去。
 */
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext } from "../types";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => null) }));
vi.mock("@/components/dev/dev-log-center", () => ({ DevLogCenter: () => null }));

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";
import { commandCenterStepPanelPlugin, COMMAND_CENTER_STEP_PANEL_PLUGIN_ID } from "../builtin/command-center-step-panel";
import { dockPanelsOf } from "../types";
import { requestPanelActivation } from "../../shell/panel-activation";

function Probe() {
  return <div data-testid="probe" />;
}

const ctxWith = (sessionId: string | null = "s1"): SessionKernelContext =>
  ({
    sessionId,
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: () => () => {} },
  }) as unknown as SessionKernelContext;

/** 任务步骤面板的真实声明，只把内容件换成探针（内容件自己会在普通会话里收起面板，与形态无关）。 */
function registerStepPanel() {
  const [mount] = dockPanelsOf(commandCenterStepPanelPlugin);
  plugins.push({ ...commandCenterStepPanelPlugin, mounts: [{ ...mount, Component: Probe }] });
}

async function openStepPanel() {
  requestPanelActivation(COMMAND_CENTER_STEP_PANEL_PLUGIN_ID);
  await waitFor(() => {
    const frame = document.querySelector(`[data-panel-id="${COMMAND_CENTER_STEP_PANEL_PLUGIN_ID}"]`);
    if (!frame) throw new Error("任务步骤面板没有展开");
  });
  return document.querySelector(`[data-panel-id="${COMMAND_CENTER_STEP_PANEL_PLUGIN_ID}"]`) as HTMLElement;
}

describe("任务步骤面板展开后不挤会话", () => {
  beforeEach(() => {
    plugins.length = 0;
    window.localStorage.clear();
    registerStepPanel();
  });

  it("展开后是悬浮窗，会话区容器上的避让宽度是 0（消息列不左移）", async () => {
    render(
      <div data-testid="host">
        <SessionPanelLayer ctx={ctxWith("s1")} />
      </div>,
    );
    const frame = await openStepPanel();
    expect(frame.getAttribute("data-panel-slot")).toBe("float");
    const host = screen.getByTestId("host");
    expect(host.style.getPropertyValue("--jishu-panel-dock-right")).toBe("0px");
    expect(host.style.getPropertyValue("--jishu-panel-dock-left")).toBe("0px");
  });

  it("旧版本按旧默认写下的「贴边停靠」记录（v3）不再读取，不会把面板拉回贴边", async () => {
    window.localStorage.setItem(
      "jishu-hub.session-layout.v3",
      JSON.stringify({ panels: { [COMMAND_CENTER_STEP_PANEL_PLUGIN_ID]: { slot: "right", hidden: false } } }),
    );
    render(
      <div data-testid="host">
        <SessionPanelLayer ctx={ctxWith("s1")} />
      </div>,
    );
    const frame = await openStepPanel();
    expect(frame.getAttribute("data-panel-slot")).toBe("float");
  });
});

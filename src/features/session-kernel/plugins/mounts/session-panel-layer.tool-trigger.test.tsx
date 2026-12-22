/**
 * 面板自动打开 ·「盯工具调用」那条路（v0.10.3 需求13 批次01 §1.1）。
 *
 * 修的缺陷：监测器把「已见调用」集合和「首拍只记不弹」标记记在 effect 局部
 * 变量里，而 effect 依赖 [enabled, ctx]——ctx 随每条消息更新重建（chat-page
 * 的 useMemo 依赖 ctxMessages），重建即重头再来：刚到的 todo create 在重订阅
 * 的首次回放里被当成历史记掉，之后的发布再见不到新 id，于是永远不弹（调研
 * 20261222 §三的静态推导，本批以代码复核确认）。修法：两样记忆挂到组件级
 * ref，跨 ctx 重挂保留——重挂回放里没见过的新调用照常触发，历史仍不弹。
 *
 * 用例走真实 SessionDataHub（订阅即回放快照 + publish 逐个回调），复现真机
 * 的节拍：消息先 seed 进快照、ctx 重建、层重订阅回放，随后 chat-page 再把
 * 同一批消息 publish 一遍（双通道投递，靠已见集合去重）。
 */
import { render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";
import { SessionDataHub } from "../../kernel/data-hub";

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";

const PLUGIN_ID = "test.tool-trigger-panel";

function Probe() {
  return <div data-testid="probe">面板在</div>;
}

const TODO_PLUGIN = {
  id: PLUGIN_ID,
  displayNameKey: "",
  displayNameFallback: "工具触发面板",
  descriptionKey: "",
  descriptionFallback: "",
  source: "builtin",
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "",
      titleFallback: "工具触发面板",
      defaultSlot: "float",
      Component: Probe,
      autoOpenOn: { tool: "todo", inputContains: { action: "create" } },
    },
  ],
} as unknown as SessionPluginDescriptor;

type HubMsg = Parameters<Parameters<SessionDataHub["subscribeMessages"]>[0]>[number][number];

const userText = (text: string): HubMsg => ({ role: "user", blocks: [{ type: "text", text }] }) as HubMsg;
const todoCall = (id: string, action: string): HubMsg =>
  ({
    role: "assistant",
    blocks: [{ type: "tool_use", id, text: "todo", input: { action, subject: "x" } }],
  }) as HubMsg;

function makeCtx(hub: SessionDataHub, sessionId: string | null = "s1"): SessionKernelContext {
  return {
    sessionId,
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: (cb: (msgs: HubMsg[]) => void) => hub.subscribeMessages(cb as never) },
  } as unknown as SessionKernelContext;
}

describe("面板自动打开 · 盯工具调用（autoOpenOn 底座）", () => {
  beforeAll(() => {
    plugins.push(TODO_PLUGIN);
  });

  // 面板显隐记在本机存储（dock-layout）——上一个用例展开面板会把
  // hidden:false 写进去，下一个用例读布局记录直接可见，与自动打开无关。
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("ctx 重建后新出现的 create 仍触发自动打开（修前：重挂回放把它当历史记掉，永不弹）", () => {
    const hub = new SessionDataHub();
    const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    expect(screen.queryByTestId("probe")).toBeNull();

    // 新消息到达：先种进快照（ctx 构造时 seed），ctx 重建、层重订阅回放
    const msgs = [userText("先列个计划再做事"), todoCall("t1", "create")];
    hub.seed({ messages: msgs as never });
    view.rerender(<SessionPanelLayer ctx={makeCtx(hub)} />);
    // 真机节拍：chat-page 随后把同一批消息 publish 一遍
    hub.publishMessages(msgs as never);

    expect(screen.getByTestId("probe")).toBeTruthy();
  });

  it("首轮回放（进入会话的历史消息）只记不弹", () => {
    const hub = new SessionDataHub();
    hub.seed({ messages: [userText("历史"), todoCall("h1", "create")] as never });
    render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    expect(screen.queryByTestId("probe")).toBeNull();
  });

  it("update 不触发；同一会话里其后的 create 触发", () => {
    const hub = new SessionDataHub();
    const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);

    const first = [userText("q"), todoCall("u1", "update")];
    hub.seed({ messages: first as never });
    view.rerender(<SessionPanelLayer ctx={makeCtx(hub)} />);
    hub.publishMessages(first as never);
    expect(screen.queryByTestId("probe")).toBeNull();

    const second = [...first, todoCall("c1", "create")];
    hub.seed({ messages: second as never });
    view.rerender(<SessionPanelLayer ctx={makeCtx(hub)} />);
    hub.publishMessages(second as never);
    expect(screen.getByTestId("probe")).toBeTruthy();
  });

  it("回放 + publish 双通道投递同一批消息不抖动（已见集合去重，展开保持）", () => {
    const hub = new SessionDataHub();
    const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    const msgs = [userText("q"), todoCall("t1", "create")];
    hub.seed({ messages: msgs as never });
    view.rerender(<SessionPanelLayer ctx={makeCtx(hub)} />);
    hub.publishMessages(msgs as never);
    hub.publishMessages(msgs as never);
    expect(screen.getByTestId("probe")).toBeTruthy();
  });
});

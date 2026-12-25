/**
 * 面板自动打开 ·「盯工具调用」那条路（v0.10.3 需求13）。
 *
 * 修的缺陷：监测器把「已见调用」集合和「首拍只记不弹」标记记在 effect 局部
 * 变量里，而 effect 依赖 [enabled, ctx]——ctx 随每条消息更新重建（chat-page
 * 的 useMemo 依赖 ctxMessages），重建即重头再来：刚到的 todo create 在重订阅
 * 的首次回放里被当成历史记掉，之后的发布再见不到新 id，于是永远不弹（改前
 * 读代码复核确认的结论，开发实例真机复现留给集中测试）。修法：两样记忆挂到
 * 组件级 ref，跨 ctx 重挂保留——重挂回放里没见过的新调用照常触发，历史仍不弹。
 *
 * 用例走真实 SessionDataHub（订阅即回放快照 + publish 逐个回调），复现真机
 * 的节拍：消息先 seed 进快照、ctx 重建、层重订阅回放，随后 chat-page 再把
 * 同一批消息 publish 一遍（双通道投递，靠已见集合去重）。
 */
import { render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";
import { SessionDataHub } from "../../kernel/data-hub";

// 触发与淘汰都走 devLog（panel 类别）——替身之后按 message 前缀数，比面板可见性
// 更精细（showPanel 幂等、面板开着后再弹看不出次数）。vi.mock 工厂会被提升，
// 替身本体要用 vi.hoisted 建。
const devLog = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dev-log", () => ({ devLog }));

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer, AUTO_OPEN_SEEN_CAP } from "./session-panel-layer";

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

/** 自动打开触发次数（每次「自动打开（工具触发）」一行）。 */
const autoOpenTriggers = () =>
  (devLog as Mock).mock.calls.filter(([, msg]) => typeof msg === "string" && String(msg).startsWith("自动打开（工具触发）")).length;
/** 已见集合封顶淘汰次数。 */
const evictLogs = () =>
  (devLog as Mock).mock.calls.filter(([, msg]) => msg === "自动打开已见集合封顶，逐最旧淘汰").length;

describe("面板自动打开 · 盯工具调用（autoOpenOn 底座）", () => {
  beforeAll(() => {
    plugins.push(TODO_PLUGIN);
  });

  // 面板显隐记在本机存储（dock-layout）——上一个用例展开面板会把
  // hidden:false 写进去，下一个用例读布局记录直接可见，与自动打开无关。
  beforeEach(() => {
    window.localStorage.clear();
    devLog.mockClear(); // 触发 / 淘汰计数按用例清零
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

  // 走查修复轮 F7：已见集合按设计不随会话重置（切回旧会话回放不弹），但长会话连用
  // 只增不减、没上限。修后封顶（AUTO_OPEN_SEEN_CAP）按 Set 插入序逐最旧淘汰到上限内；
  // 不走「清空 + 首拍重录」式重建——超长会话每一拍都以首拍回放收场、拍末又把标记
  // 翻假，新调用永远轮不到弹（活锁）。被淘汰的最早那批调用号重见时会被当新调用
  // 弹一次（showPanel 幂等，面板不抖）。触发断言只下界：重订阅级联会把被淘汰的
  // 最旧一条当新调用重弹，精确总数不可靠。
  it("已见集合封顶逐最旧淘汰：新调用照常触发不被活锁（修复轮 F7）", () => {
    const hub = new SessionDataHub();
    const view = render(<SessionPanelLayer ctx={makeCtx(hub)} />);
    view.rerender(<SessionPanelLayer ctx={makeCtx(hub)} />); // 首拍空回放，「首拍只记不弹」翻真
    expect(autoOpenTriggers()).toBe(0);
    expect(evictLogs()).toBe(0);

    // 一拍超出上限的新调用：每个各触发一次；拍末封顶淘汰（修前无上限、无淘汰——下一句修前红）
    const flood = Array.from({ length: AUTO_OPEN_SEEN_CAP + 1 }, (_, i) => todoCall(`cap-${i}`, "create"));
    const floodMsgs = [userText("q"), ...flood];
    hub.seed({ messages: floodMsgs as never });
    view.rerender(<SessionPanelLayer ctx={makeCtx(hub)} />);
    hub.publishMessages(floodMsgs as never);
    expect(autoOpenTriggers()).toBeGreaterThanOrEqual(AUTO_OPEN_SEEN_CAP + 1);
    expect(evictLogs()).toBeGreaterThanOrEqual(1);

    // 同一订阅上直接发带新调用的一拍（不经重订阅重臂「首拍只记不弹」）：新调用照常触发。
    // 对照「清空 + 首拍重录」式整体重建：超长会话每一拍都以首拍回放收场、拍末又把
    // 标记翻假，新调用永远轮不到弹（活锁）；逐最旧淘汰没有这个问题
    const beforeNew = autoOpenTriggers();
    hub.publishMessages([...floodMsgs, todoCall("cap-new", "create")] as never);
    expect(autoOpenTriggers()).toBeGreaterThan(beforeNew);
    expect(evictLogs()).toBeGreaterThan(1); // 新调用入集合后再触顶，集合持续有界
  });
});

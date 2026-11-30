/**
 * 面板「每个新会话自动展开」（v0.9.5 需求1 批次4 的 autoOpen = every-session）。
 *
 * 评审修复轮 R2 的 M5 用例原盯「仅任务会话」面板的补判（任务上下文晚于会话 id
 * 到达）；「仅任务会话」这个作用域已随任务实现在 v0.10.0 移除，这里保留与作用域
 * 无关的两条：进入会话时自动展开一次（新对话页不展开）；用户收起之后，同一个
 * 会话里的上下文重渲染不会把面板重新弹开。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));
vi.mock("@/components/dev/dev-log-center", () => ({ DevLogCenter: () => null }));

const PLUGIN_ID = "test.auto-open-panel";
const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";
import { setPluginConfigForTest } from "../config-plane";

function Probe({ ctx }: { ctx: SessionKernelContext }) {
  return <div data-testid="probe">{ctx.sessionId}</div>;
}

const ctxWith = (sessionId: string | null = "s1"): SessionKernelContext =>
  ({
    sessionId,
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: () => () => {} },
  }) as unknown as SessionKernelContext;

describe("面板自动展开 · 每个新会话（autoOpen = every-session）", () => {
  beforeAll(() => {
    plugins.push({
      id: PLUGIN_ID,
      displayNameKey: "",
      displayNameFallback: "自动展开面板",
      descriptionKey: "",
      descriptionFallback: "",
      source: "builtin",
      mounts: [{ kind: "dock-panel", titleKey: "", titleFallback: "自动展开面板", defaultSlot: "float", Component: Probe }],
    } as unknown as SessionPluginDescriptor);
  });

  beforeEach(() => {
    window.localStorage.clear();
    setPluginConfigForTest({ "ui.autoOpen": "every-session" }, PLUGIN_ID);
  });

  it("M5-1 进入会话时自动展开；新对话页（没有会话）不展开", async () => {
    const view = render(<SessionPanelLayer ctx={ctxWith(null)} />);
    expect(screen.queryByTestId("probe")).toBeNull();
    view.rerender(<SessionPanelLayer ctx={ctxWith("s1")} />);
    expect(await screen.findByTestId("probe")).toBeTruthy();
  });

  it("M5-2 用户收起面板后，同一个会话里的上下文重渲染不会把面板重新弹开", async () => {
    const view = render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    await screen.findByTestId("probe");
    fireEvent.click(screen.getByTitle("收起为胶囊"));
    await waitFor(() => expect(screen.queryByTestId("probe")).toBeNull());
    // 同一个会话里上下文换引用重渲染（消息到达、流式状态更新都是新对象）
    view.rerender(<SessionPanelLayer ctx={ctxWith("s1")} />);
    view.rerender(<SessionPanelLayer ctx={ctxWith("s1")} />);
    expect(screen.queryByTestId("probe")).toBeNull();
  });
});

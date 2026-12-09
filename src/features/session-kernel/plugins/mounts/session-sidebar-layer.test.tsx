/**
 * 右侧栏的会话页一侧（v0.10.0 装包后第三轮反馈：公共右侧栏 + 收起为胶囊）。
 * 对应用例 tests/06-测试清单.md §十八 CU-Q3、CU-Q4。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";

vi.mock("@/components/dev/dev-log-center", () => ({ DevLogPanel: () => null }));

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";
import { SessionSidebarLayer } from "./session-sidebar-layer";
import {
  collapseSessionSidebar,
  getSessionSidebarState,
  openSessionSidebar,
  registerSidebarRenderer,
  resetSessionSidebarForTest,
  setSessionSidebarEffectiveWidth,
} from "../../shell/session-sidebar";

function Probe({ text }: { text: string }) {
  return <div data-testid={`probe-${text}`}>{text}</div>;
}

const ctxWith = (): SessionKernelContext =>
  ({
    sessionId: "s1",
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: () => () => {} },
  }) as unknown as SessionKernelContext;

const shell = () => document.querySelector("[data-right-sidebar][data-sidebar-plugin]") as HTMLElement | null;

function mountBoth() {
  return render(
    <>
      <SessionPanelLayer ctx={ctxWith()} />
      <SessionSidebarLayer ctx={ctxWith()} />
    </>,
  );
}

describe("会话页的右侧栏：产物中心走公共外壳", () => {
  beforeEach(() => {
    resetSessionSidebarForTest();
    window.localStorage.clear();
    plugins.length = 0;
    plugins.push(
      {
        id: "test.artifacts",
        displayNameKey: "",
        displayNameFallback: "产物中心",
        descriptionKey: "",
        descriptionFallback: "",
        source: "builtin",
        mounts: [{ kind: "sidebar-panel", titleKey: "", titleFallback: "产物中心", Component: () => <Probe text="产物面板" /> }],
      } as unknown as SessionPluginDescriptor,
      {
        id: "test.float",
        displayNameKey: "",
        displayNameFallback: "悬浮件",
        descriptionKey: "",
        descriptionFallback: "",
        source: "builtin",
        mounts: [{ kind: "dock-panel", titleKey: "", titleFallback: "悬浮件", defaultSlot: "float", Component: () => <Probe text="悬浮面板" /> }],
      } as unknown as SessionPluginDescriptor,
    );
  });

  it("能力中心 → 产物中心：外壳是公共右侧栏（data-right-sidebar），标题「产物中心」；头部收起 = 变胶囊，不是关闭；点胶囊再展开", async () => {
    mountBoth();
    expect(shell()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    fireEvent.click(screen.getByTitle("产物中心"));
    await waitFor(() => expect(shell()).not.toBeNull());
    expect(shell()).toHaveAttribute("data-sidebar-plugin", "test.artifacts");
    expect(shell()).toHaveTextContent("产物中心");
    expect(screen.getByTestId("probe-产物面板")).toBeInTheDocument();
    expect(getSessionSidebarState()).toMatchObject({ openId: "test.artifacts", collapsed: false });

    // 头部收起钮 → 胶囊（住户还在）
    fireEvent.click(screen.getByTitle("收起面板"));
    await waitFor(() => expect(shell()).toBeNull());
    expect(getSessionSidebarState()).toMatchObject({ openId: "test.artifacts", collapsed: true });
    const capsule = screen.getByTitle("展开产物中心");
    expect(capsule).toHaveTextContent("产物中心");

    // 点胶囊 → 展开
    fireEvent.click(capsule);
    await waitFor(() => expect(shell()).not.toBeNull());
    expect(getSessionSidebarState().collapsed).toBe(false);
    expect(screen.queryByTitle("展开产物中心")).toBeNull();
  });

  it("能力中心按钮：右侧栏展开着时点它 = 收起为胶囊；收起着时点它 = 弹清单（与悬浮面板同一口径）", async () => {
    mountBoth();
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    fireEvent.click(screen.getByTitle("产物中心"));
    await waitFor(() => expect(shell()).not.toBeNull());
    // 再点能力中心按钮（它现在是产物中心的图标，名字是产物中心）→ 收起为胶囊
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    await waitFor(() => expect(getSessionSidebarState().collapsed).toBe(true));
    expect(screen.getByTitle("展开产物中心")).toBeInTheDocument();
    // 收起着再点 → 弹清单
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    expect(screen.getByTitle("悬浮件")).toBeInTheDocument();
  });

  it("清单开着按 Esc 关；点外部照旧关（v0.10.1 需求1 A2-1）", () => {
    mountBoth();
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    expect(document.querySelector("[data-session-hub-list]")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector("[data-session-hub-list]")).toBeNull();
    // 关了以后再按 Esc 不出事；再点按钮还能开
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    expect(document.querySelector("[data-session-hub-list]")).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(document.querySelector("[data-session-hub-list]")).toBeNull();
  });

  it("清单里的名字 = 点开以后右侧栏标题行上的名字（都取面板标题，v0.10.1 需求1 A2-1）", async () => {
    mountBoth();
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    expect(screen.getByTitle("产物中心")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("产物中心"));
    await waitFor(() => expect(shell()).not.toBeNull());
    expect(shell()?.querySelector("[data-right-sidebar-title]")).toHaveTextContent("产物中心");
  });

  it("面板是怎么开的由宿主告诉面板（入参 requested）：插件自己请求弹开的和人点开的分得开，面板不必读壳层状态", async () => {
    // v0.10.1 评审 P1：产物中心为了拿这一个布尔值自己去订阅了壳层的右侧栏状态（内建插件 → 布局，方向反了）。
    // 现在由这一层当入参交给面板；面板只认入参。
    const seen: boolean[] = [];
    plugins.length = 0;
    plugins.push({
      id: "test.probe",
      displayNameKey: "",
      displayNameFallback: "探针",
      descriptionKey: "",
      descriptionFallback: "",
      source: "builtin",
      mounts: [{
        kind: "sidebar-panel",
        titleKey: "",
        titleFallback: "探针面板",
        Component: ({ requested }: { ctx: SessionKernelContext; requested?: boolean }) => {
          seen.push(requested === true);
          return <Probe text="探针面板" />;
        },
      }],
    } as unknown as SessionPluginDescriptor);
    const occupant = { id: "test.probe", titleKey: "", titleFallback: "探针面板" };
    render(<SessionSidebarLayer ctx={ctxWith()} />);

    // 插件自己请求弹开的（ctx.openPanel 那一条路）
    act(() => openSessionSidebar(occupant, { requested: true }));
    await waitFor(() => expect(screen.getByTestId("probe-探针面板")).toBeInTheDocument());
    expect(seen[seen.length - 1]).toBe(true);

    // 人又点开同一个面板：改回「人点开的」，面板跟着重画
    act(() => openSessionSidebar(occupant));
    expect(seen[seen.length - 1]).toBe(false);
    expect(seen.length).toBeGreaterThanOrEqual(2);
  });

  it("拖右栏宽度时面板内容不跟着重画（宽度只归外壳管）", async () => {
    let renders = 0;
    plugins.length = 0;
    plugins.push({
      id: "test.counter",
      displayNameKey: "",
      displayNameFallback: "计数",
      descriptionKey: "",
      descriptionFallback: "",
      source: "builtin",
      mounts: [{
        kind: "sidebar-panel",
        titleKey: "",
        titleFallback: "计数面板",
        Component: () => {
          renders += 1;
          return <Probe text="计数面板" />;
        },
      }],
    } as unknown as SessionPluginDescriptor);
    render(<SessionSidebarLayer ctx={ctxWith()} />);
    act(() => openSessionSidebar({ id: "test.counter", titleKey: "", titleFallback: "计数面板" }));
    await waitFor(() => expect(shell()).not.toBeNull());
    const before = renders;
    // 拖拽条拖动：生效宽度每帧都在变
    act(() => {
      for (let width = 200; width <= 480; width += 8) setSessionSidebarEffectiveWidth(width);
    });
    expect(renders, "宽度变了三十多次，面板内容一次都不该跟着重画").toBe(before);
    // 外壳自己拿到了最后的宽度
    expect(getSessionSidebarState().effectiveWidth).toBe(480);
  });

  it("别处登记的住户（任务指挥台的「需要你处理」）收起时，胶囊也画在能力中心旁：图标 + 标题 + 条数；点它展开", () => {
    openSessionSidebar({
      id: "command-center.attention",
      titleKey: "commandCenter.attention.title",
      titleFallback: "需要你处理",
      icon: "bell",
      badge: 3,
    });
    collapseSessionSidebar();
    mountBoth();
    // 这一层不认识这个住户：外壳不画
    expect(shell()).toBeNull();
    const capsule = screen.getByTitle("展开需要你处理");
    expect(capsule).toHaveTextContent("需要你处理");
    expect(capsule).toHaveTextContent("3");
    fireEvent.click(capsule);
    expect(getSessionSidebarState()).toMatchObject({ openId: "command-center.attention", collapsed: false });
    // 展开后外壳由指挥台自己那一层画，这里仍然不画
    expect(shell()).toBeNull();
    expect(screen.queryByTitle("展开需要你处理")).toBeNull();
  });

  it("离开会话页（这一层卸载）：正开着的会话插件住户，还有别的层能画（登记了）→ 不收；没人能画 → 收掉", () => {
    const view = mountBoth();
    fireEvent.click(screen.getByRole("button", { name: "能力中心" }));
    fireEvent.click(screen.getByTitle("产物中心"));
    expect(getSessionSidebarState().openId).toBe("test.artifacts");

    // 任务指挥台的右侧栏挂着、也说能画这个住户 → 会话页卸载不收它
    const unregister = registerSidebarRenderer("command-center", (id) => id === "test.artifacts");
    view.unmount();
    expect(getSessionSidebarState().openId).toBe("test.artifacts");

    // 只剩会话页这一层能画 → 卸载即收掉（不留一条空白的让位）
    unregister();
    resetSessionSidebarForTest();
    const again = mountBoth();
    openSessionSidebar({ id: "test.artifacts", titleKey: "", titleFallback: "产物中心" });
    expect(getSessionSidebarState().openId).toBe("test.artifacts");
    again.unmount();
    expect(getSessionSidebarState().openId).toBeNull();
  });

  it("离开会话页时不动别的区域的住户（指挥台的「需要你处理」）", () => {
    const view = mountBoth();
    openSessionSidebar({ id: "command-center.attention", titleKey: "", titleFallback: "需要你处理" });
    view.unmount();
    expect(getSessionSidebarState().openId).toBe("command-center.attention");
  });
});

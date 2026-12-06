/**
 * 指挥台的右侧栏与看板的能力中心（v0.10.0 装包后第三轮反馈）。
 * 用户原话：「现在右侧需要你处理是一个固定的侧边栏，无法折叠，样式也不一致……上方标题栏样式是和
 * 会话标题对齐一致的，侧边栏可以收起来」「产物的看板也支持接入插件入口……这需要在声明插件的时候
 * 增加一项是否支持任务看板使用」；裁决：收起后「变成右上角胶囊」、看板插件「都开在右侧栏」。
 * 对应用例 tests/06-测试清单.md §十八 CU-Q5~Q9、Q12、Q13、Q13b。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { SessionKernelContext, SessionPluginDescriptor } from "@/features/session-kernel/plugins/types";
import { getSessionSidebarState, openSessionSidebar, registerSidebarRenderer, resetSessionSidebarForTest } from "@/features/session-kernel/shell/session-sidebar";
import { takePendingPluginCenterTarget } from "@/lib/plugin-center-nav";
import { CommandCenterProvider, useCommandCenter, type CommandCenterState } from "../use-command-center";
import { installBackend } from "../__fixtures__/mock-backend";
import { makeDetail, makeStep, makeTask } from "../__fixtures__/test-data";
import { ATTENTION_SIDEBAR_ID, BoardHub, CommandCenterRightSidebar, boardPluginsOf, buildBoardPluginContext } from "./right-sidebar";

const { invokeMock, registry } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  registry: { plugins: [] as unknown[], enabled: new Set<string>() },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/features/session-kernel/plugins/registry", () => ({
  listSessionPlugins: () => registry.plugins,
  useEnabledSessionPlugins: () => registry.enabled,
}));
// 看板上没有会话：这里只关心「面板拿到上下文后面板画出来了」，上下文本身另有用例。
vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));
vi.mock("@/features/session-kernel/plugins/hub-capabilities", () => ({
  buildOverlayPluginContext: () => ({ hub: { listSessions: async () => [] } }),
}));

/** 让用例能调指挥台的动作（换选中任务）。 */
let cc: CommandCenterState | null = null;
function CcProbe() {
  cc = useCommandCenter();
  return null;
}

const stuckDetail = (taskId: string) =>
  makeDetail({
    task: makeTask({ id: taskId, title: `任务${taskId.slice(-1)}`, attention_steps: 1 }),
    steps: [
      makeStep({
        id: `${taskId}-s1`,
        task_id: taskId,
        attention: "stuck",
        suspected_stuck: true,
        status: "running",
        recent_progress: [{ at: Date.now() - 60_000, kind: "text", text: "正在跑测试" }],
      }),
    ],
  });

const quietDetail = (taskId: string) =>
  makeDetail({
    task: makeTask({ id: taskId }),
    steps: [makeStep({ id: `${taskId}-s1`, task_id: taskId })],
  });

const attentionAside = () =>
  document.querySelector('[data-right-sidebar][data-command-center-sidebar="attention"]') as HTMLElement | null;
const boardAside = () =>
  document.querySelector("[data-right-sidebar][data-command-center-sidebar]") as HTMLElement | null;

function mount(initialTaskId: string | null) {
  return render(
    <CommandCenterProvider initialTaskId={initialTaskId}>
      <CcProbe />
      <BoardHub />
      <CommandCenterRightSidebar />
    </CommandCenterProvider>,
  );
}

/** 右侧栏自动打开是副作用，等它落定。 */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

describe("指挥台的右侧栏：「需要你处理」用公共外壳，可收起为胶囊", () => {
  beforeEach(async () => {
    resetSessionSidebarForTest();
    registry.plugins.length = 0;
    registry.enabled = new Set();
    await i18n.changeLanguage("zh");
  });
  afterEach(() => {
    resetSessionSidebarForTest();
    vi.restoreAllMocks();
  });

  it("CU-Q5 选中的任务有要处理的事 → 右侧栏自动打开：公共外壳（data-right-sidebar）、标题「需要你处理」、角标 1、标题行与会话头同高同内边距", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    const aside = attentionAside() as HTMLElement;
    expect(screen.getByRole("complementary", { name: "需要你处理" })).toBe(aside);
    expect(aside.querySelector("[data-right-sidebar-badge]")).toHaveTextContent("1");
    const header = (aside.querySelector("[data-right-sidebar-title]") as HTMLElement).parentElement as HTMLElement;
    expect(header.className).toContain("h-[44px]");
    expect(header.className).toContain("px-5");
    // 卡片是原来的「需要你处理」面板
    expect(aside.querySelector('[data-attention-step-id="task-1-s1"]')).not.toBeNull();
    expect(getSessionSidebarState()).toMatchObject({ openId: ATTENTION_SIDEBAR_ID, collapsed: false });
  });

  it("CU-Q6 没有要处理的事 → 右侧栏不出现（没有外壳、没有胶囊）", async () => {
    const detail = quietDetail("task-1");
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": detail } });
    const view = mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    expect(attentionAside()).toBeNull();
    expect(screen.queryByTitle(/展开需要你处理/)).toBeNull();
    expect(getSessionSidebarState().openId).toBeNull();
    view.unmount();
  });

  it("CU-Q7 有 → 无：事情处理完，右侧栏自己关掉（胶囊也不留）", async () => {
    const busy = stuckDetail("task-1");
    const data = { tasks: [makeTask({ attention_steps: 1 })], details: { "task-1": busy } as Record<string, ReturnType<typeof makeDetail>> };
    installBackend(invokeMock, data);
    mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    data.details["task-1"] = quietDetail("task-1");
    await act(async () => {
      await cc?.refresh("task-1");
    });
    await waitFor(() => expect(attentionAside()).toBeNull());
    expect(screen.queryByTitle(/展开需要你处理/)).toBeNull();
    expect(getSessionSidebarState().openId).toBeNull();
  });

  it("CU-Q8 点收起 → 外壳消失、右上角出带条数的胶囊；点胶囊 → 重新展开；这个任务期间不再自动弹开", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    fireEvent.click(screen.getByTitle("收起面板"));
    await waitFor(() => expect(attentionAside()).toBeNull());
    expect(getSessionSidebarState()).toMatchObject({ openId: ATTENTION_SIDEBAR_ID, collapsed: true });
    const capsule = await screen.findByTitle("展开需要你处理");
    expect(capsule).toHaveTextContent("1");

    // 条数没变、详情重查 → 不自己弹开（人收起过的，这个任务期间说了算）
    await act(async () => {
      await cc?.refresh("task-1");
    });
    await settle();
    expect(attentionAside()).toBeNull();
    expect(screen.getByTitle("展开需要你处理")).toBeInTheDocument();

    // 点胶囊 → 展开
    fireEvent.click(screen.getByTitle("展开需要你处理"));
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    expect(getSessionSidebarState().collapsed).toBe(false);
    expect(screen.queryByTitle("展开需要你处理")).toBeNull();
  });

  it("CU-Q9 换一个任务重新算：上个任务收起过，新任务有要处理的事 → 重新自动打开；新任务没有 → 关掉", async () => {
    installBackend(invokeMock, {
      tasks: [
        makeTask({ attention_steps: 1 }),
        makeTask({ id: "task-2", title: "第二个任务", attention_steps: 1 }),
        makeTask({ id: "task-3", title: "第三个任务" }),
      ],
      details: {
        "task-1": stuckDetail("task-1"),
        "task-2": stuckDetail("task-2"),
        "task-3": quietDetail("task-3"),
      },
    });
    mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    fireEvent.click(screen.getByTitle("收起面板"));
    await waitFor(() => expect(screen.getByTitle("展开需要你处理")).toBeInTheDocument());

    // 换到有事的任务 → 自动重新打开（显示它的事）
    act(() => cc?.selectTask("task-2"));
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    expect(attentionAside()?.querySelector('[data-attention-step-id="task-2-s1"]')).not.toBeNull();
    expect(getSessionSidebarState().collapsed).toBe(false);

    // 换到没事的任务 → 关掉，胶囊也没了
    act(() => cc?.selectTask("task-3"));
    await waitFor(() => expect(attentionAside()).toBeNull());
    expect(screen.queryByTitle("展开需要你处理")).toBeNull();
    expect(getSessionSidebarState().openId).toBeNull();
  });

  it("CU-S4 新建任务期间（什么都不选）：上一个任务的「需要你处理」不算数 → 正开着的右侧栏自己收掉、胶囊也不留；点回任务 → 重新自动打开", async () => {
    //（装包后第五轮回归时量出来的：点「新建任务」后上一个任务的右侧栏会把表单挤成一栏。
    // 第八轮反馈第 4 条起「新建」= 什么都不选：会话页签是新会话页、看板页签是新建表单。）
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());

    // 点左栏「新建任务」：什么都不选了
    act(() => cc?.startFromConversation());
    expect(cc?.selectedTaskId).toBeNull();
    await waitFor(() => expect(attentionAside()).toBeNull());
    expect(screen.queryByTitle("展开需要你处理")).toBeNull();
    expect(getSessionSidebarState().openId).toBeNull();

    // 新建期间那个任务有动静也不弹开
    await act(async () => {
      await cc?.refresh("task-1");
    });
    await settle();
    expect(attentionAside()).toBeNull();

    // 点回这个任务 → 有事就重新打开
    act(() => cc?.selectTask("task-1"));
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    expect(getSessionSidebarState()).toMatchObject({ openId: ATTENTION_SIDEBAR_ID, collapsed: false });
  });

  it("CU-S5 人把「需要你处理」收起成胶囊后点「新建任务」：胶囊也收掉（没有选中的任务，它没有内容可指）；点回任务时不自己弹开、胶囊摆回来（收起的记忆还在）", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    fireEvent.click(screen.getByTitle("收起面板"));
    await waitFor(() => expect(screen.getByTitle("展开需要你处理")).toBeInTheDocument());

    act(() => cc?.startFromConversation());
    await settle();
    // 新建期间：没有「需要你处理」的栏，也没有角标为 0 的胶囊（角标数的是选中的任务，这时没有）。
    expect(attentionAside()).toBeNull();
    expect(screen.queryByTitle("展开需要你处理")).toBeNull();
    expect(getSessionSidebarState().openId).toBeNull();

    // 点回这个任务：人为它收起过——不自己弹开，胶囊摆回来；点胶囊才展开。
    act(() => cc?.selectTask("task-1"));
    await settle();
    expect(attentionAside()).toBeNull();
    await waitFor(() => expect(screen.getByTitle("展开需要你处理")).toBeInTheDocument());
    expect(getSessionSidebarState()).toMatchObject({ openId: ATTENTION_SIDEBAR_ID, collapsed: true });
    fireEvent.click(screen.getByTitle("展开需要你处理"));
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    expect(getSessionSidebarState().collapsed).toBe(false);
  });

  it("CU-S5b 人收起过的任务：新建期间人开着一个别的面板，回到任务时它不被顶掉（胶囊这时不摆）", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    fireEvent.click(screen.getByTitle("收起面板"));
    await waitFor(() => expect(screen.getByTitle("展开需要你处理")).toBeInTheDocument());
    act(() => cc?.startFromConversation());
    await settle();
    expect(getSessionSidebarState().openId).toBeNull();

    // 新建期间开着一个别的面板（看板插件 / 别的住户）：回到任务时不抢它。
    registerSidebarRenderer("test.other", (id) => id === "test.other");
    act(() => openSessionSidebar({ id: "test.other", titleKey: "", titleFallback: "别的面板" }));
    act(() => cc?.selectTask("task-1"));
    await settle();
    expect(getSessionSidebarState()).toMatchObject({ openId: "test.other", collapsed: false });
    expect(screen.queryByTitle("展开需要你处理")).toBeNull();
  });

  it("CU-Q12 离开指挥台：自己这一侧的住户收掉，不跨页面残留", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    const view = mount("task-1");
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    view.unmount();
    expect(getSessionSidebarState().openId).toBeNull();
  });
});

describe("看板的能力中心：声明了「支持任务看板」的插件开在右侧栏", () => {
  const boardPlugin = {
    id: "test.board",
    displayNameKey: "",
    displayNameFallback: "看板面板",
    descriptionKey: "",
    descriptionFallback: "",
    source: "builtin",
    icon: "bug",
    taskBoard: true,
    mounts: [
      {
        kind: "sidebar-panel",
        titleKey: "",
        titleFallback: "看板面板",
        Component: ({ ctx }: { ctx: SessionKernelContext }) => {
          ctx.subscribe.messages(() => {});
          return <div data-testid="board-panel">看板面板内容 · 会话 {ctx.sessionId ?? "（没有）"}</div>;
        },
      },
    ],
  } as unknown as SessionPluginDescriptor;
  const sessionOnly = {
    id: "test.session-only",
    displayNameKey: "",
    displayNameFallback: "只在会话里的面板",
    descriptionKey: "",
    descriptionFallback: "",
    source: "builtin",
    mounts: [
      {
        kind: "sidebar-panel",
        titleKey: "",
        titleFallback: "只在会话里的面板",
        Component: () => <div data-testid="session-panel">只在会话里</div>,
      },
    ],
  } as unknown as SessionPluginDescriptor;

  it("CU-Q13d 看板上打开的插件拿到的上下文：会话面是空的、不炸（订阅 / 命令都是空操作），全局面在", async () => {
    const ctx = buildBoardPluginContext();
    expect(ctx.sessionId).toBeNull();
    expect(ctx.messages).toEqual([]);
    expect(ctx.hub).toBeDefined();
    const off = ctx.subscribe.messages(() => {});
    expect(() => {
      off();
      ctx.openPanel("x");
      ctx.insertToComposer("x");
      void ctx.confirmDialog({ title: "t" });
    }).not.toThrow();
    await expect(ctx.confirmDialog({ title: "t" })).resolves.toBe(false);

    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(document.querySelector('[data-board-hub-entry="test.board"]')).not.toBeNull());
    fireEvent.click(document.querySelector('[data-board-hub-entry="test.board"]') as HTMLElement);
    await waitFor(() => expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.board"));
    // 面板渲染时真的用到了 ctx（订阅 + 读会话号），没有炸、外壳照常画出来
    expect(screen.getByTestId("board-panel")).toBeInTheDocument();
  });

  beforeEach(async () => {
    resetSessionSidebarForTest();
    registry.plugins.length = 0;
    registry.plugins.push(boardPlugin, sessionOnly);
    registry.enabled = new Set(["test.board", "test.session-only"]);
    await i18n.changeLanguage("zh");
  });
  afterEach(() => resetSessionSidebarForTest());

  it("CU-Q13 清单只列声明了 taskBoard 且已启用的插件；点一个 → 面板开在同一个右侧栏里；再点按钮收起为胶囊", async () => {
    expect(boardPluginsOf(new Set(["test.board", "test.session-only"])).map((p) => p.id)).toEqual(["test.board"]);
    expect(boardPluginsOf(new Set(["test.session-only"]))).toEqual([]);

    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    expect(boardAside()).toBeNull();

    // 看板右上角的能力中心 → 清单里只有支持看板的那个
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(document.querySelector("[data-board-hub-list]")).not.toBeNull());
    const list = document.querySelector("[data-board-hub-list]") as HTMLElement;
    expect(list.querySelector('[data-board-hub-entry="test.board"]')).not.toBeNull();
    expect(list.querySelector('[data-board-hub-entry="test.session-only"]')).toBeNull();

    // 点开 → 开在右侧栏（公共外壳），标题 = 面板名
    fireEvent.click(list.querySelector('[data-board-hub-entry="test.board"]') as HTMLElement);
    await waitFor(() => expect(boardAside()).not.toBeNull());
    expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.board");
    expect(boardAside()).toHaveTextContent("看板面板");
    expect(screen.getByTestId("board-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("session-panel")).toBeNull();

    // 按钮现在代表这个面板：点它 = 收起为胶囊；胶囊点开 = 展开
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(boardAside()).toBeNull());
    expect(screen.getByTitle("展开看板面板")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("展开看板面板"));
    await waitFor(() => expect(boardAside()).not.toBeNull());
    expect(getSessionSidebarState().collapsed).toBe(false);
  });

  it("v0.10.1 需求1 A2-1：清单开着按 Esc 关；关了以后再按不出事", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(document.querySelector("[data-board-hub-list]")).not.toBeNull());
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[data-board-hub-list]")).toBeNull());
    fireEvent.keyDown(window, { key: "Escape" });
    // 再点按钮还能开
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(document.querySelector("[data-board-hub-list]")).not.toBeNull());
  });

  it("v0.10.1 需求1 A2-1：清单里的名字 = 点开以后右侧栏标题行上的名字——取面板标题，不是插件名", async () => {
    // 插件名与面板标题不同的：像产物中心（英文界面清单里曾叫 Artifact Center、标题行叫 Artifacts）
    registry.plugins.push({
      id: "test.named",
      displayNameKey: "",
      displayNameFallback: "产物中心（插件名）",
      descriptionKey: "",
      descriptionFallback: "",
      source: "builtin",
      taskBoard: true,
      mounts: [
        {
          kind: "sidebar-panel",
          titleKey: "",
          titleFallback: "产物",
          Component: () => <div data-testid="named-panel">内容</div>,
        },
      ],
    } as unknown as SessionPluginDescriptor);
    registry.enabled = new Set(["test.board", "test.session-only", "test.named"]);
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    const entry = await waitFor(() => {
      const node = document.querySelector('[data-board-hub-entry="test.named"]');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(entry).toHaveAttribute("title", "产物");
    expect(entry.textContent).toBe("产物");
    fireEvent.click(entry);
    await waitFor(() => expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.named"));
    await waitFor(() => expect(boardAside()?.querySelector("[data-right-sidebar-title]")).toHaveTextContent(/^产物$/));
    expect(boardAside()?.querySelector("[data-right-sidebar-title]")).not.toHaveTextContent("插件名");
  });

  it("v0.10.1 需求1 A2-1：英文界面——条目名是整个名字（不切成四个字母），清单上的字都是英文；名字取面板标题", async () => {
    await i18n.changeLanguage("en");
    registry.plugins.push(
      {
        id: "test.log",
        displayNameKey: "",
        displayNameFallback: "Dev Log Center",
        descriptionKey: "",
        descriptionFallback: "",
        source: "builtin",
        taskBoard: true,
        mounts: [
          {
            kind: "sidebar-panel",
            titleKey: "",
            titleFallback: "Dev Log Center",
            Component: () => <div data-testid="log-panel">logs</div>,
          },
        ],
      } as unknown as SessionPluginDescriptor,
      // 产物中心那一对真实的键：英文里插件名是 Artifact Center、面板标题是 Artifacts。
      {
        id: "test.artifacts",
        displayNameKey: "sessionPlugins.artifacts.name",
        displayNameFallback: "产物中心",
        descriptionKey: "",
        descriptionFallback: "",
        source: "builtin",
        taskBoard: true,
        mounts: [
          {
            kind: "sidebar-panel",
            titleKey: "sessionPlugins.artifacts.panelTitle",
            titleFallback: "产物中心",
            Component: () => <div data-testid="artifacts-panel">artifacts</div>,
          },
        ],
      } as unknown as SessionPluginDescriptor,
    );
    registry.enabled = new Set(["test.board", "test.session-only", "test.log", "test.artifacts"]);
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    const entry = await waitFor(() => {
      const node = document.querySelector('[data-board-hub-entry="test.log"]');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(entry.textContent).toBe("Dev Log Center");
    const list = document.querySelector("[data-board-hub-list]") as HTMLElement;
    expect(list.textContent).toContain("Capability Hub");
    expect(list.textContent).toContain("Panels · click to toggle");
    // 清单里是三个：看板面板 + Dev Log Center + Artifacts（只在会话里的那个不进看板的清单）
    expect(document.querySelectorAll("[data-board-hub-list] [data-board-hub-entry]")).toHaveLength(3);
    expect(list.textContent).toContain("3 panels");
    // 清单自己的字都是英文（条目名跟着插件走，这里不查）
    for (const chinese of ["能力中心", "点击调度", "管理插件"]) {
      expect(list.textContent).not.toContain(chinese);
    }

    // 清单里的名字和点开以后标题行上的名字是同一个：都是面板标题（Artifacts），不是插件名（Artifact Center）
    const artifacts = document.querySelector('[data-board-hub-entry="test.artifacts"]') as HTMLElement;
    expect(artifacts).toHaveAttribute("title", "Artifacts");
    expect(artifacts.textContent).toBe("Artifacts");
    fireEvent.click(artifacts);
    await waitFor(() => expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.artifacts"));
    await waitFor(() => expect(boardAside()?.querySelector("[data-right-sidebar-title]")).toHaveTextContent(/^Artifacts$/));
    expect(document.querySelector("[data-board-hub-list]")).toBeNull();
  });

  it("CU-Q13b 看板上开了插件之后，「需要你处理」还有路回去：清单第一张卡回到它；按钮上不重复报数", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    // 「需要你处理」自动打开着。
    await waitFor(() => expect(attentionAside()).not.toBeNull());

    // 开一个看板插件 → 它占了右侧栏
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(document.querySelector("[data-board-hub-list]")).not.toBeNull());
    fireEvent.click(document.querySelector('[data-board-hub-entry="test.board"]') as HTMLElement);
    await waitFor(() => expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.board"));

    // 按钮现在代表这个面板：点它 = 把面板收起为胶囊（与会话页能力中心同一口径）
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(boardAside()).toBeNull());
    expect(screen.getByTitle("展开看板面板")).toBeInTheDocument();
    // 按钮上不报「还有几件要处理」（v0.10.0 一页纸批注后同一天的用户反馈：「很多重复信息显示，
    // 比如标题，需要你处理，这些优化下，不要重复显示」）：标题栏的任务条已经报了。
    expect(document.querySelector("[data-board-hub-pending]")).toBeNull();

    // 再点 → 清单；第一张卡 = 需要你处理 → 点它回到「需要你处理」
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    const entry = await waitFor(() => {
      const node = document.querySelector("[data-board-hub-attention-entry]");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(entry).toHaveTextContent("需要你处理");
    fireEvent.click(entry);
    await waitFor(() => expect(attentionAside()).not.toBeNull());
    expect(getSessionSidebarState()).toMatchObject({ openId: ATTENTION_SIDEBAR_ID, collapsed: false });
    expect(document.querySelector("[data-board-hub-list]")).toBeNull();
  });

  it("v0.10.0 一页纸批注第 5 条：看板右上角有设置按钮，点了直达插件中心「任务指挥台」卡的设置", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    const navigated: string[] = [];
    const onManage = () => navigated.push("manage");
    const onOpen = (e: Event) => navigated.push((e as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener("jishu:navigate-manage", onManage);
    window.addEventListener("jishu:plugin-center-open", onOpen);
    try {
      fireEvent.click(document.querySelector("[data-board-settings-button]") as HTMLElement);
    } finally {
      window.removeEventListener("jishu:navigate-manage", onManage);
      window.removeEventListener("jishu:plugin-center-open", onOpen);
    }
    expect(navigated).toEqual(["manage", "session.command-center"]);
    expect(takePendingPluginCenterTarget()).toEqual({ id: "session.command-center", open: "settings" });
    expect(takePendingPluginCenterTarget()).toBeNull();
  });

  it("CU-Q13c 「会话」页签里的会话页也能画这个插件时（它那一层挂着），指挥台不重复画外壳；它卸载后这里接着画", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(document.querySelector("[data-board-hub-list]")).not.toBeNull());
    fireEvent.click(document.querySelector('[data-board-hub-entry="test.board"]') as HTMLElement);
    await waitFor(() => expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.board"));

    // 会话页那一层挂上来、说它也能画 → 这里不画（住户还开着，不是被收掉）
    const offSession = registerSidebarRenderer("session", (id) => id === "test.board");
    await waitFor(() => expect(boardAside()).toBeNull());
    expect(getSessionSidebarState()).toMatchObject({ openId: "test.board", collapsed: false });

    // 会话页那一层卸载 → 这里接着画
    offSession();
    await waitFor(() => expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.board"));
  });

  it("没有支持看板的插件、也没有住户时，能力中心按钮不画；设置按钮照画（设置入口不依赖有没有看板插件）", async () => {
    registry.enabled = new Set(["test.session-only"]);
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    expect(document.querySelector("[data-board-hub-button]")).toBeNull();
    expect(document.querySelector("[data-board-settings-button]")).not.toBeNull();
  });
});

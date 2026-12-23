/**
 * 指挥台的右侧栏与看板的能力中心（v0.10.0 装包后第三轮反馈；v0.10.3 需求2 后半改版）。
 * 「需要你处理」面板去掉（用户裁决乙）：有等你的事时角标亮、点进去落那个任务的主会话；
 * 看板插件照旧开在右侧栏、可收起为胶囊。对应用例 CU-Q5'、Q13、Q13b（改版）。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { SessionKernelContext, SessionPluginDescriptor } from "@/features/session-kernel/plugins/types";
import { getSessionSidebarState, registerSidebarRenderer, resetSessionSidebarForTest } from "@/features/session-kernel/shell/session-sidebar";
import { CommandCenterProvider, useCommandCenter, type CommandCenterState } from "../use-command-center";
import { installBackend } from "../__fixtures__/mock-backend";
import { makeDetail, makeStep, makeTask } from "../__fixtures__/test-data";
import { BoardHub, CommandCenterRightSidebar, boardPluginsOf, buildBoardPluginContext } from "./right-sidebar";
import { getViewMode, resetCenterViewForTests } from "../command-center-view";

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
  document.querySelector('[data-right-sidebar][data-command-center-sidebar="attention"]');
const attentionBadge = () => document.querySelector("[data-board-hub-attention]") as HTMLElement | null;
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

describe("「需要你处理」的角标：面板已去掉，亮着、点进去落主会话", () => {
  beforeEach(async () => {
    resetSessionSidebarForTest();
    resetCenterViewForTests();
    registry.plugins.length = 0;
    registry.enabled = new Set();
    await i18n.changeLanguage("zh");
  });
  afterEach(() => {
    resetSessionSidebarForTest();
    resetCenterViewForTests();
    vi.restoreAllMocks();
  });

  it("CU-Q5' 选中的任务有要处理的事：右侧栏不再自动出「需要你处理」面板，BoardHub 上角标亮、带条数", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    // 面板整个去掉：右侧栏没有 attention 住户，壳层里也没人登记它。
    expect(attentionAside()).toBeNull();
    expect(getSessionSidebarState().openId).toBeNull();
    // 角标亮：铃铛钮 + 条数。
    const badge = await waitFor(() => {
      const node = attentionBadge();
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(badge.querySelector("[data-board-hub-attention-count]")).toHaveTextContent("1");
  });

  it("CU-Q6' 没有要处理的事：角标不出现", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    expect(attentionBadge()).toBeNull();
  });

  it("CU-Q5'' 点角标 → 直接落到那个任务的主会话（任务选中 + 页签切到「会话」）", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    const badge = await waitFor(() => attentionBadge() as HTMLElement);
    fireEvent.click(badge);
    await settle();
    expect(getViewMode()).toBe("chat");
    expect(cc?.selectedTaskId).toBe("task-1");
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

  it("CU-Q13b 看板上开着插件面板时，「需要你处理」的角标照常亮；点它不占右侧栏、直接落主会话", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ attention_steps: 1 })],
      details: { "task-1": stuckDetail("task-1") },
    });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();

    // 开一个看板插件 → 它占了右侧栏
    fireEvent.click(document.querySelector("[data-board-hub-button]") as HTMLElement);
    await waitFor(() => expect(document.querySelector("[data-board-hub-list]")).not.toBeNull());
    fireEvent.click(document.querySelector('[data-board-hub-entry="test.board"]') as HTMLElement);
    await waitFor(() => expect(boardAside()).toHaveAttribute("data-command-center-sidebar", "test.board"));

    // 「需要你处理」没有面板可回去（面板已去掉）；角标照常亮。
    expect(attentionAside()).toBeNull();
    const badge = attentionBadge();
    expect(badge).not.toBeNull();
    expect(document.querySelector("[data-board-hub-pending]")).toBeNull();

    // 点角标 = 落到那个任务的主会话（不占右侧栏，插件面板留在原处）。
    fireEvent.click(badge as HTMLElement);
    await settle();
    expect(getViewMode()).toBe("chat");
    expect(cc?.selectedTaskId).toBe("task-1");
    expect(getSessionSidebarState()).toMatchObject({ openId: "test.board" });
  });

  it("看板右上角这一排里没有设置齿轮（指挥台设置的入口在标题栏任务条上，见 task-bar.test.tsx）", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    expect(document.querySelector("[data-board-hub]")).not.toBeNull();
    expect(document.querySelector("[data-board-hub] [data-board-settings-button]")).toBeNull();
    expect(screen.queryByRole("button", { name: "指挥台设置" })).toBeNull();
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

  it("没有支持看板的插件、也没有住户时，能力中心按钮不画", async () => {
    registry.enabled = new Set(["test.session-only"]);
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": quietDetail("task-1") } });
    mount("task-1");
    await waitFor(() => expect(cc?.detail).not.toBeNull());
    await settle();
    expect(document.querySelector("[data-board-hub-button]")).toBeNull();
  });
});

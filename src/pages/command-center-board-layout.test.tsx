/**
 * 看板页与会话页同一副版式（v0.10.0 装包后第五轮反馈）。
 * 用户原话：「任务指挥台看板的页面，和会话页面调整成一样的宽度，只是会话页面中间是会话区，看板页面
 * 中间是看板内容」「能力中心同理，应该在右上角，和会话页面相同的位置」。
 * 对应用例 tests/06-测试清单.md §二十二。
 *
 * jsdom 不排版：这里锚定的是「用的是不是同一条规则」（类名、结构、共用的常量 + 源码守卫）；
 * 真实像素由场景包 FB-26 在开发实例上量（看板列与会话列的左右缘、两页能力中心按钮的位置）。
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { makeDetail, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import { resetCenterViewForTests, setViewMode } from "@/features/command-center/command-center-view";
import { BOARD_HUB_POSITION_CLASS } from "@/features/command-center/components/right-sidebar";
import { resetSessionSidebarForTest } from "@/features/session-kernel/shell/session-sidebar";

const { invokeMock, registry } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  registry: { plugins: [] as unknown[], enabled: new Set<string>() },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));
vi.mock("@/pages/chat-page", () => ({ ChatPage: () => <div data-testid="chat-page" /> }));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));
// 能在看板上打开的插件由用例给（能力中心按钮画不画取决于有没有这样的插件）。
vi.mock("@/features/session-kernel/plugins/registry", () => ({
  listSessionPlugins: () => registry.plugins,
  useEnabledSessionPlugins: () => registry.enabled,
}));
vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));
vi.mock("@/features/session-kernel/plugins/hub-capabilities", () => ({
  buildOverlayPluginContext: () => ({ hub: { listSessions: async () => [] } }),
}));

const BOARD_PLUGIN = {
  id: "test.board",
  displayNameKey: "test.board.name",
  displayNameFallback: "看板插件",
  taskBoard: true,
  mounts: [],
};

const columnOf = (c: HTMLElement) => c.querySelector('[data-task-view="board"] > [data-board-column]') as HTMLElement | null;
const hubLayerOf = (c: HTMLElement) => c.querySelector("[data-command-center-main] > main > [data-board-hub-layer]") as HTMLElement | null;

async function openBoard() {
  const { container } = render(
    <CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />,
  );
  await waitFor(() => expect(columnOf(container)).not.toBeNull());
  return container;
}

describe("看板页与会话页同一副版式（装包后第五轮反馈）", () => {
  beforeEach(() => {
    registry.plugins = [BOARD_PLUGIN];
    registry.enabled = new Set(["test.board"]);
    resetSessionSidebarForTest();
    installBackend(invokeMock, {
      tasks: [makeTask()],
      details: { "task-1": makeDetail({ task: makeTask(), steps: [makeStep()] }) },
    });
  });
  afterEach(() => {
    cleanup();
    resetCenterViewForTests();
    resetSessionSidebarForTest();
  });

  it("看板的内容列和会话页的会话列是同一条宽度规则：居中、最宽 max(820px, 70%)、列内左右各 16", async () => {
    const container = await openBoard();
    const column = columnOf(container)!;
    expect(column).toHaveClass("mx-auto", "w-full", "max-w-[var(--message-content-max-width)]", "px-4");
    // 滚动容器自己不再留左右边距（边距在列内，和会话列同一层），列才是「和会话区一样宽」的那一栏。
    const scroller = column.parentElement!;
    expect(scroller.className).not.toMatch(/\bpx-/);
    expect(scroller.className).not.toMatch(/max-w-/);
    // 源码守卫：会话列（消息列表、输入框）用的就是这一条；哪天会话列的规则变了，这里会红——看板列要跟着改。
    const read = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf-8");
    expect(read("index.css")).toMatch(/--message-content-max-width:\s*max\(820px,\s*70%\)/);
    for (const f of ["components/sessions/message-view.tsx", "components/sessions/chat-input.tsx"]) {
      expect(read(f), f).toContain("mx-auto w-full max-w-[var(--message-content-max-width)]");
    }
  });

  it("能力中心不在任务详情的表头里，浮在主区右上角——和会话页的能力中心同一个屏幕位置", async () => {
    const container = await openBoard();
    // 不再是表头操作区里的一个按钮
    expect(container.querySelector('[data-task-view="board"] header [data-board-hub]')).toBeNull();
    expect(container.querySelector('[data-task-view="board"] [data-board-hub]')).toBeNull();
    // 是主区（不随内容滚动的那一层）右上角的浮层
    const layer = hubLayerOf(container)!;
    expect(layer).toHaveClass("absolute", "inset-0", "pointer-events-none");
    const anchor = layer.firstElementChild as HTMLElement;
    expect(anchor.className).toContain("pointer-events-auto");
    expect(anchor.className).toContain(BOARD_HUB_POSITION_CLASS);
    expect(layer.querySelector("[data-board-hub] [data-board-hub-button]")).not.toBeNull();
    // 会话页的按钮浮在「会话头下面的会话区」右上角 right-2 top-2：会话头 h-[44px]（border-box，下边框算在内）；
    // 看板没有会话头那一行，补上这一段——44px + top-2（偏移跟着根字号走，不写死 rem：根字号 15px 时 top-2 是 7.5px）。
    expect(BOARD_HUB_POSITION_CLASS).toBe("right-2 top-[calc(44px+0.5rem)]");
    // 源码守卫：会话页那边的数（会话头高、按钮偏移）变了，这边要跟着算。
    const read = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf-8");
    expect(read("pages/chat-page.tsx")).toMatch(/px-5 h-\[44px\] flex items-center border-b/);
    expect(read("features/session-kernel/plugins/mounts/session-panel-layer.tsx")).toContain('absolute right-2 top-2 flex items-center gap-2');
  });

  it("能力中心只在看板上画：切到会话页签没有（会话页有自己的），回看板又有；打开新建表单时没有", async () => {
    const container = await openBoard();
    expect(hubLayerOf(container)).not.toBeNull();

    act(() => setViewMode("chat"));
    await waitFor(() => expect(container.querySelector('[data-task-view="chat"]')).not.toBeNull());
    expect(hubLayerOf(container)).toBeNull();

    act(() => setViewMode("board"));
    await waitFor(() => expect(hubLayerOf(container)).not.toBeNull());

    fireEvent.click(container.querySelector('[data-sidebar-action="new-task"]') as HTMLElement);
    await waitFor(() => expect(container.querySelector('[data-create-layout="create-task"]')).not.toBeNull());
    expect(hubLayerOf(container)).toBeNull();
  });
});

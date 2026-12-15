/**
 * 看板页与会话页同一副版式（v0.10.0 装包后第五轮反馈）。
 * 用户原话：「任务指挥台看板的页面，和会话页面调整成一样的宽度，只是会话页面中间是会话区，看板页面
 * 中间是看板内容」「能力中心同理，应该在右上角，和会话页面相同的位置」。
 *
 * jsdom 不排版：这里锚定的是「用的是不是同一条规则」（类名、结构、共用的常量 + 源码守卫）；
 * 真实像素由场景包 FB-26 在开发实例上量（看板列与会话列的左右缘、两页能力中心按钮的位置）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { makeDetail, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import { resetCenterViewForTests, setViewMode } from "@/features/command-center/command-center-view";
import { BOARD_HUB_CLEAR_CLASS, BOARD_HUB_POSITION_CLASS } from "@/features/command-center/components/right-sidebar";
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
vi.mock("@/pages/chat-page", async () => {
  const { ChatPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return { ChatPage: ChatPageStub };
});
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
  await showBoard("task-1");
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

  it("能力中心不在任务详情的表头里，浮在主区右上角——贴右上角，和详情第一行的操作按钮同一行", async () => {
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
    // 贴右上角（用户 2026-12-04：「任务指挥台的能力中心位置没有贴右上角」）：看板根 py-4、这一排按钮高 h-8，
    // 所以离主区顶边 top-4 时正与详情第一行的操作按钮（同样 py-4 起步、同样高）中心对齐。
    // 此前为了「和会话页相同的位置」补了 44px 的会话头高度，结果比详情第一行低一截、悬在中间。
    expect(BOARD_HUB_POSITION_CLASS).toBe("right-2 top-4");
    // 源码守卫：看板根的内边距变了，这边要跟着改。（2026-12-11 起滚动区常留着滚动条的位置，和会话页同一条规则。）
    const read = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf-8");
    expect(read("features/command-center/components/task-detail.tsx")).toContain(
      'className="@container h-full overflow-y-auto py-4 [scrollbar-gutter:stable]" data-task-id={task.id} data-task-status={task.status} data-task-view="board"',
    );
  });

  it("主区不够宽时，看板的内容列顶部让出能力中心那一排——不叠在详情第一行右端的操作按钮上（评审修复）", async () => {
    const container = await openBoard();
    const column = columnOf(container)!;
    expect(column.className.split(/\s+/)).toContain(BOARD_HUB_CLEAR_CLASS);
    // 让位的门槛跟着根字号走：列的 820px 不随字号变，这一排（胶囊 11rem + 间距 + 两个按钮）全是 rem。要让开的
    // 是这一排最宽 16rem + 离右缘 0.5rem + 间隙 0.5rem = 17rem；列右缘到主区右缘是 (主区宽 − 820px) / 2 + 1rem，
    // 所以主区宽 ≥ 820px + 32rem 才够，取 34rem 留余量（15px 字号下是 1330px）。
    // pt-10（2.5rem）：这一排的下沿 1rem + 2rem，加 0.5rem 间隙，减看板根自己的上内边距 1rem。
    expect(BOARD_HUB_CLEAR_CLASS).toBe("@max-[calc(820px_+_34rem)]:pt-10");
    expect(BOARD_HUB_POSITION_CLASS).toBe("right-2 top-4");
    // 源码守卫：胶囊的宽度上限、这一排按钮的高、看板根的上内边距，哪一个变了上面的数都要重算。
    const read = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf-8");
    expect(read("components/sidebar/right-sidebar.tsx")).toMatch(/max-w-44/);
    expect(read("features/command-center/components/right-sidebar.tsx")).toMatch(/relative flex h-8 w-8 items-center/);
    // 宽主区不让：会话页的列规则原样（区块间距是看板自己的，v0.10.1 起走间距刻度上的 16px）。
    expect(column.className).toContain("mx-auto flex w-full max-w-[var(--message-content-max-width)] flex-col gap-4 px-4");
  });

  it("能力中心只在看板上画：切到会话页签没有（会话页有自己的），回看板又有；新会话页与新建表单上都没有（停在看板点「新建任务」直接是表单）", async () => {
    const container = await openBoard();
    expect(hubLayerOf(container)).not.toBeNull();

    act(() => setViewMode("chat"));
    await waitFor(() => expect(container.querySelector('[data-task-view="chat"]')).not.toBeNull());
    expect(hubLayerOf(container)).toBeNull();

    act(() => setViewMode("board"));
    await waitFor(() => expect(hubLayerOf(container)).not.toBeNull());

    // 左栏「新建任务」：在哪儿点就留在哪儿（v0.10.1 需求4 批次08）——停在看板，出来的是新建任务表单，能力中心没有。
    fireEvent.click(container.querySelector('[data-sidebar-action="new-task"]') as HTMLElement);
    await waitFor(() => expect(container.querySelector('[data-create-layout="create-task"]')).not.toBeNull());
    expect(container.querySelector("[data-command-center-start] [data-start-page]")).toBeNull();
    expect(container.querySelector('[data-task-view="board"]')).toBeNull();
    expect(hubLayerOf(container)).toBeNull();
    // 表单上「取消」：回会话页签的常规新会话页（发起页），那里也没有能力中心（会话页有自己的）。
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(container.querySelector("[data-command-center-start] [data-start-page]")).not.toBeNull());
    expect(container.querySelector('[data-create-layout="create-task"]')).toBeNull();
    expect(hubLayerOf(container)).toBeNull();
  });
});

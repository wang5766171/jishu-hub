/**
 * 任务指挥台页面（v0.10.0 需求2）：三栏、表头入口、任务列表、选中加载详情、
 * 右栏只在有需要处理的事时出现。
 */
import type { ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { showBoardWithoutTask } from "@/features/command-center/__fixtures__/open-create-form";
import { START_INPUT_NAME } from "@/features/command-center/__fixtures__/start-page-stub";
import { getViewMode, resetCenterViewForTests, setViewMode } from "@/features/command-center/command-center-view";
afterEach(() => resetCenterViewForTests());
import {
  makeBatch,
  makeDetail,
  makeStep,
  makeTask,
} from "@/features/command-center/__fixtures__/test-data";
import type { StepStatus, TaskStatus } from "@/features/command-center/types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

// 智能体头像：真的 AgentLogo 要主题提供者，这里换成只画记号的替身（图标有没有接上靠记号核对）。
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));
// 没选任务时会话页签里是常规新会话页（发起页，第八轮反馈第 3 条）：换成只照发起适配画的替身，发起页本身的用例在
// command-center-start.test。
vi.mock("@/pages/chat-page", async () => {
  const { ChatPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return { ChatPage: ChatPageStub };
});

const STEP_STATUS_ZH: Record<StepStatus, string> = {
  queued: "排队中",
  ready: "就绪",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  interrupted: "已打断",
  blocked: "受阻",
  skipped: "已跳过",
  cancelled: "已取消",
  paused: "已暂缓",
};

const TASK_STATUS_ZH: Record<TaskStatus, string> = {
  pending: "待分派",
  dispatching: "分派中",
  confirming: "待确认方案",
  active: "进行中",
  attention: "需要你处理",
  done: "已完成",
  cancelled: "已取消",
};

const STATUSES = Object.keys(STEP_STATUS_ZH) as StepStatus[];

function renderPage(props: Partial<ComponentProps<typeof CommandCenterPage>> = {}) {
  const onBack = vi.fn();
  const onOpenSession = vi.fn();
  const utils = render(<CommandCenterPage onBack={onBack} onOpenSession={onOpenSession} {...props} />);
  return { onBack, onOpenSession, ...utils };
}

/** 详情页不再写一遍任务标题（标题栏的任务条里有，用户 2026-12-04：「很多重复信息显示，比如标题」）：等看板落到某个任务上。 */
const boardOf = (taskId: string) => showBoard(taskId);

function allStatusesDetail() {
  const steps = STATUSES.map((status, index) =>
    makeStep({
      id: `task-1-s${index + 1}`,
      position: index + 1,
      title: `第${index + 1}步`,
      status,
      attention: "none",
    }),
  );
  return makeDetail({ steps, task: makeTask({ total_steps: steps.length, running_steps: 1 }) });
}

describe("CommandCenterPage", () => {
  beforeEach(() => {
    installBackend(invokeMock);
  });

  it("左栏：列表区顶上写「任务指挥台」与「全部空间」；「会话工作区」回到会话；左栏里没有设置齿轮，入口在标题栏任务条上；没有任务时两个页签各是「新建」的一副样子", async () => {
    installBackend(invokeMock, { tasks: [] });
    const { onBack } = renderPage();

    const sidebar = screen.getByRole("navigation", { name: "任务列表" }).closest("[data-sidebar-mode='tasks']") as HTMLElement;
    // 列表区顶上的标题回答「下面这份列表属于谁」：任务不属于任何空间，所以不写空间名，用徽标说明范围。
    expect(within(sidebar).getByText("任务指挥台")).toBeInTheDocument();
    expect(within(sidebar).getByText("全部空间")).toBeInTheDocument();
    const back = within(sidebar).getByRole("button", { name: "会话工作区" });
    expect(back).toHaveAttribute("data-workspace-entry", "sessions");
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);

    // 左栏里不放指挥台设置的齿轮（标题栏左区有一枚系统「设置」，两处挨着的齿轮分不清各管什么）
    expect(within(sidebar).queryByRole("button", { name: "指挥台设置" })).toBeNull();
    expect(within(sidebar).queryByText("指挥台设置")).toBeNull();

    // 没有任务：默认在「会话」页签，右栏是常规新会话页（发起页，装包后第七轮反馈第 1 条）；左栏列表「暂无任务」，
    // 「需要你处理」栏不出现。
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(screen.queryByText(/还没有任务/)).toBeNull();
    expect(within(sidebar).getByText("暂无任务")).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "需要你处理" })).toBeNull();
    // 切到看板页签：直接是新建任务表单（第八轮反馈第 4 条；不再有「还没有任务」的引导）。
    // （指挥台设置的入口在标题栏任务条上，不在这一页里——见 task-bar.test.tsx。）
    await showBoardWithoutTask();
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始任务" })).toBeInTheDocument();
    expect(screen.queryByText(/还没有任务/)).toBeNull();
    expect(screen.queryByText(/新建第一个任务/)).toBeNull();
    // 整页零弹窗。
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("一个任务都没有：左栏「新建任务」是唯一叫这个名字的按钮；新会话页 ⇄ 新建表单随页签切", async () => {
    installBackend(invokeMock, { tasks: [] });
    renderPage();
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    expect(screen.getAllByRole("button", { name: "新建任务" })).toHaveLength(1);
    await showBoardWithoutTask();
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
  });

  it("有任务、没带任务进入：不用点列表，右栏直接是最近有动静的那个任务（v0.10.0 公司实测反馈第 11 条，用户：「默认进入最近的一个任务中」）", async () => {
    const later = makeTask({
      id: "task-2",
      title: "重构设置页",
      goal: "把设置页重构成两栏",
      updated_at: makeTask().updated_at + 5000,
    });
    installBackend(invokeMock, {
      tasks: [makeTask(), later],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: later, steps: [] }) },
    });
    const { container } = renderPage();
    await showBoard("task-2");
    // 落在 task-2 上：右栏是它的目标，左栏里它那一行高亮。
    expect(await screen.findByText(/把设置页重构成两栏/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重构设置页/ })).toHaveAttribute("data-selected", "true");
    expect(screen.getByRole("button", { name: /给登录页加验证码/ })).not.toHaveAttribute("data-selected", "true");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-2" }]);
    expect(screen.queryByText(/从左侧选择一个任务/)).toBeNull();
    expect(screen.queryByText(/还没有任务/)).toBeNull();
    expect(container.querySelector('[data-page="command-center"]')).not.toBeNull();
  });

  it("点「新建任务」赶在任务清单前面：清单到了不抢——什么都不选，留在会话页签的新会话页；看板页签是表单，取消回新会话页", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": makeDetail() } });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_list_tasks") {
        await gate;
        return [makeTask()];
      }
      return base(cmd, args);
    });
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    await act(async () => {
      release();
    });
    // 清单到了：左栏里有任务，但没有被「自动落在最近的任务上」带跑——什么都不选，右栏是新会话页。
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /给登录页加验证码/ })).not.toHaveAttribute("data-selected", "true");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
    // 切到看板页签：表单开着，同样没有选中任务；取消回新会话页，还是什么都不选。
    await showBoardWithoutTask();
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
    // 没有任务被选中：两个页签里都不出现任务的详情。
    expect(screen.queryByText(/给登录页加图形验证码\s+并补上测试/)).toBeNull();
  });

  it("带着「落在新建任务页」进来（上次是从新建任务页离开的）：清单到了也不选任务，右栏是发起页", async () => {
    const later = makeTask({
      id: "task-2",
      title: "重构设置页",
      goal: "把设置页重构成两栏",
      updated_at: makeTask().updated_at + 5000,
    });
    installBackend(invokeMock, {
      tasks: [makeTask(), later],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: later, steps: [] }) },
    });
    renderPage({ focusTask: { taskId: null, newTask: true, key: 1 } });
    // 清单到了（左栏里两行任务都出来了）：最近有动静的那个也没有被选中，右栏是发起页。
    await waitFor(() => expect(screen.getByRole("button", { name: /重构设置页/ })).toBeInTheDocument());
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重构设置页/ })).not.toHaveAttribute("data-selected", "true");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
  });

  it("在看板上点「新建任务」：停在看板、什么都不选，出来的是新建任务表单（在哪儿点的新建就留在哪儿）；表单上「取消」回新会话页；点列表里的任务回去，停在会话页签", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": makeDetail() } });
    renderPage();
    await showBoard("task-1");
    // v0.10.1 需求4 批次08（用户 2026-12-15 晚：「在看板页面，点击新建任务进的是会话页面，这个改成一致逻辑吧，
    // 在看板新建就进看板」）：以前一律切到会话页签。
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(getViewMode()).toBe("board");
    expect(screen.getByRole("button", { name: /给登录页加验证码/ })).not.toHaveAttribute("data-selected", "true");
    // 表单上的「取消」：回会话页签的新会话页。
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(getViewMode()).toBe("chat");
    // 点列表里的任务回去：停在会话页签（「取消」把页签切到了会话）。
    fireEvent.click(screen.getByRole("button", { name: /给登录页加验证码/ }));
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-1"]')).not.toBeNull());
    expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull();
  });

  it("PT-F7 / PT-F8 进入指挥台默认在「会话」页签；进去之后换任务不动页签——在看板上换，停在看板（装包后第九轮反馈，用户：「我在看板，点击任务列表，就进入看板，现在在看板点击列表也进会话，只有在常规会话区切到任务控制台的时候才默认进会话」）", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "重构设置页", goal: "把设置页重构成两栏" })],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: makeTask({ id: "task-2" }), steps: [] }) },
    });
    const { unmount } = renderPage();
    // 没带任务进入：最近有动静的那个任务自动被选中——这时还在默认的「会话」页签上（第七轮反馈第 1 条不变）。
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"]')).not.toBeNull());
    expect(getViewMode()).toBe("chat");
    // 人在看板上换到另一个任务：还停在看板，看板换成那个任务（以前这里会跳回会话）。
    await showBoard();
    fireEvent.click(screen.getByRole("button", { name: /重构设置页/ }));
    await waitFor(() =>
      expect(document.querySelector('[data-task-id="task-2"][data-task-view="board"]')).not.toBeNull(),
    );
    expect(getViewMode()).toBe("board");
    expect(document.querySelector('[data-task-view="chat"]')).toBeNull();
    // 在会话页签上换任务：也还在会话页签。
    act(() => setViewMode("chat"));
    fireEvent.click(screen.getByRole("button", { name: /给登录页加验证码/ }));
    await waitFor(() =>
      expect(document.querySelector('[data-task-id="task-1"][data-task-view="chat"]')).not.toBeNull(),
    );
    expect(getViewMode()).toBe("chat");
    // 离开再进来（从会话区切到任务指挥台）：默认又是「会话」。
    await showBoard();
    unmount();
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"]')).not.toBeNull());
    expect(getViewMode()).toBe("chat");
  });

  it("左栏任务列表：分组标题条可折叠；搜索按标题 / 目标 / 涉及空间过滤，没有匹配时提示", async () => {
    installBackend(invokeMock, {
      tasks: [
        makeTask({ id: "a", title: "给登录页加验证码", project_paths: ["D:\\work\\alpha"] }),
        makeTask({
          id: "b",
          title: "重构设置页",
          status: "done",
          completed_steps: 3,
          running_steps: 0,
          attention_steps: 0,
          total_steps: 3,
        }),
      ],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: makeTask({ id: "task-2" }) }) },
    });
    renderPage();
    const list = await screen.findByRole("navigation", { name: "任务列表" });
    const rowA = () => within(list).queryByRole("button", { name: /给登录页加验证码/ });
    const rowB = () => within(list).queryByRole("button", { name: /重构设置页/ });
    await waitFor(() => expect(rowA()).not.toBeNull());
    expect(rowB()).not.toBeNull();

    // 分组标题条：折叠后这一组的行不显示，再点开恢复。
    const runningHeader = list.querySelector('button[data-sidebar-group="running"]') as HTMLElement;
    expect(runningHeader).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(runningHeader);
    expect(runningHeader).toHaveAttribute("aria-expanded", "false");
    expect(rowA()).toBeNull();
    expect(rowB()).not.toBeNull();
    fireEvent.click(runningHeader);
    expect(rowA()).not.toBeNull();

    // 搜索：标题。
    const search = within(list.closest("[data-sidebar-mode='tasks']") as HTMLElement).getByPlaceholderText("搜索任务");
    fireEvent.change(search, { target: { value: "加验证码" } });
    expect(rowA()).not.toBeNull();
    expect(rowB()).toBeNull();
    // 搜索：涉及的空间名。
    fireEvent.change(search, { target: { value: "alpha" } });
    expect(rowA()).not.toBeNull();
    expect(rowB()).toBeNull();
    // 没有匹配。
    fireEvent.change(search, { target: { value: "不存在的任务" } });
    expect(rowA()).toBeNull();
    expect(rowB()).toBeNull();
    expect(within(list).getByText("没有匹配的任务")).toBeInTheDocument();
    // 清空后全部回来。
    fireEvent.change(search, { target: { value: "" } });
    expect(rowA()).not.toBeNull();
    expect(rowB()).not.toBeNull();
  });

  it("任务列表：每行有标题、状态、进度，需要处理的有标记；没有的不带标记", async () => {
    installBackend(invokeMock, {
      tasks: [
        makeTask({ attention_steps: 1 }),
        makeTask({
          id: "task-2",
          title: "重构设置页",
          status: "done",
          completed_steps: 3,
          running_steps: 0,
          attention_steps: 0,
          total_steps: 3,
        }),
      ],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: makeTask({ id: "task-2" }) }) },
    });
    const { container } = renderPage();
    const list = await screen.findByRole("navigation", { name: "任务列表" });

    const rowOne = within(list).getByRole("button", { name: /给登录页加验证码/ });
    const rowTwo = within(list).getByRole("button", { name: /重构设置页/ });
    expect(within(rowOne).getByText("进行中")).toBeInTheDocument();
    expect(within(rowTwo).getByText("已完成")).toBeInTheDocument();
    expect(within(rowOne).getByText("0/2")).toBeInTheDocument();
    expect(within(rowTwo).getByText("3/3")).toBeInTheDocument();
    // 需要你处理：行首亮红点（与会话行首的状态灯同一个槽位），悬停提示写明；不需要的不亮。
    const light = rowOne.querySelector('[data-attention="true"]') as HTMLElement;
    expect(light).toHaveAttribute("data-row-light", "attention");
    expect(light).toHaveAttribute("title", "需要你处理");
    expect(rowTwo.querySelector('[data-attention="true"]')).toBeNull();
    expect(rowTwo.querySelector("[data-row-light]")).toBeNull();

    // 进页面时已经自动落在最近有动静的那个任务上（两个一样新 → 清单里靠前的 task-1）并读了它的详情；
    await waitFor(() => expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-1" }]));
    expect(rowOne).toHaveAttribute("data-selected", "true");
    // 点第二行 → 选中它并读它的详情。
    fireEvent.click(rowTwo);
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-1" }, { taskId: "task-2" }]),
    );
    expect(container.querySelector('[data-page="command-center"]')).not.toBeNull();
  });

  it("只有一个任务：进页面就落在它上面（不用点）→ 加载详情并渲染目标、验收标准与每个步骤及其状态文案", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": allStatusesDetail() } });
    const { container } = renderPage();
    await showBoard("task-1");
    const row = await screen.findByRole("button", { name: /给登录页加验证码/ });
    // 没带任务进来：清单到了自动落在最近有动静的任务上，详情跟着读。
    await waitFor(() => expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-1" }]));
    expect(row).toHaveAttribute("data-selected", "true");

    fireEvent.click(row);
    expect(await screen.findByText(/给登录页加图形验证码\s+并补上测试/)).toBeInTheDocument();
    expect(screen.getByText("登录必须先过验证码")).toBeInTheDocument();
    // 分派模型一行写的是显示名（智能体名 + 模型选择器里那一项的标签），不是内部标识。
    expect(await screen.findByText("Jishu Agent · 智谱 · glm-5.3")).toBeInTheDocument();

    for (const [index, status] of STATUSES.entries()) {
      const card = container.querySelector(`li[data-step-id="task-1-s${index + 1}"]`);
      expect(card, `步骤 ${index + 1}`).not.toBeNull();
      expect(within(card as HTMLElement).getByText(`步骤 ${index + 1} · 第${index + 1}步`)).toBeInTheDocument();
      expect(within(card as HTMLElement).getByText(STEP_STATUS_ZH[status])).toBeInTheDocument();
    }
    // 项目名取路径最后一段，完整路径放在 title。
    const project = screen.getAllByText("项目：jishu-hub")[0];
    expect(project).toHaveAttribute("title", "D:\\work\\jishu-hub");
  });

  it("点「新建任务」：什么都不选，页签不动（停在看板就是新建表单）；再点列表里刚才那个任务回得去（v0.10.0 公司实测反馈第 5 条 + 装包后第七轮反馈第 1 条 + v0.10.1 需求4 批次08）", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": makeDetail() } });
    renderPage();
    const row = await screen.findByRole("button", { name: /给登录页加验证码/ });
    await showBoard("task-1");
    fireEvent.click(row);
    expect(await screen.findByText(/给登录页加图形验证码\s+并补上测试/)).toBeInTheDocument();
    expect(row).toHaveAttribute("data-selected", "true");

    // 点「新建任务」：什么都不选（列表里没有高亮的行），页签不动（还在看板，v0.10.1 需求4 批次08）——
    // 右栏换成新建任务表单；原任务的详情不在。
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(getViewMode()).toBe("board");
    expect(screen.queryByText(/给登录页加图形验证码\s+并补上测试/)).toBeNull();
    expect(row).not.toHaveAttribute("data-selected", "true");

    // 看板页签里是新建任务表单，同样没有选中任务。
    await showBoardWithoutTask();
    expect(screen.getByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(row).not.toHaveAttribute("data-selected", "true");

    // 再点刚才那个任务：表单收起、回到它的详情（还是刚才那个任务，页签不动：留在看板）。
    fireEvent.click(row);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-task-id="task-1"][data-task-view="board"]')).not.toBeNull());
    expect(row).toHaveAttribute("data-selected", "true");

    // 表单上的「取消」（从看板页签进的表单）：回新会话页，还是什么都不选。
    // （点「新建任务」时停在看板：出来的是表单，页签不动。）
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    await screen.findByRole("textbox", { name: "要做成什么" });
    expect(getViewMode()).toBe("board");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(getViewMode()).toBe("chat");
    expect(row).not.toHaveAttribute("data-selected", "true");
  });

  it("任务状态文案齐全（待分派 / 分派中 / 进行中 / 需要你处理 / 已完成 / 已取消）", async () => {
    installBackend(invokeMock, {
      tasks: (Object.keys(TASK_STATUS_ZH) as TaskStatus[]).map((status, index) =>
        makeTask({ id: `t-${index}`, title: `任务${index}`, status }),
      ),
    });
    renderPage();
    const list = await screen.findByRole("navigation", { name: "任务列表" });
    for (const [index, status] of (Object.keys(TASK_STATUS_ZH) as TaskStatus[]).entries()) {
      const row = within(list).getByRole("button", { name: new RegExp(`任务${index}`) });
      expect(within(row).getByText(TASK_STATUS_ZH[status])).toBeInTheDocument();
    }
  });

  it("右栏「需要你处理」只在有需要处理的事时出现", async () => {
    const plain = makeDetail();
    const needsHandling = makeDetail({
      task: makeTask({ status: "attention", attention_steps: 1 }),
      steps: [makeStep({ attention: "stuck", suspected_stuck: true })],
    });
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "卡住的任务", status: "attention", attention_steps: 1 })],
      details: { "task-1": plain, "task-2": needsHandling },
    });
    renderPage();
    const rowOne = await screen.findByRole("button", { name: /给登录页加验证码/ });
    await showBoard("task-1");
    fireEvent.click(rowOne);
    await screen.findByText(/给登录页加图形验证码\s+并补上测试/);
    expect(screen.queryByRole("complementary", { name: "需要你处理" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /卡住的任务/ }));
    const panel = await screen.findByRole("complementary", { name: "需要你处理" });
    expect(within(panel).getByText("步骤 1 疑似卡住")).toBeInTheDocument();
  });

  it("任务详情与步骤卡显示执行模型：定格了的详情写「执行者 · 模型」；步骤卡只在实际用的和任务定格的不一样时写「执行：执行者 · 模型」——某一步在会话里手动切过，显示实际用的那个（公司实测反馈轮第 7 条）", async () => {
    const frozen = makeTask({ executor_provider: "zhipu", executor_model: "flash" });
    installBackend(invokeMock, {
      tasks: [frozen],
      details: {
        "task-1": makeDetail({
          task: frozen,
          steps: [
            makeStep({ executor_model: { provider: "zhipu", model: "flash" } }),
            makeStep({
              id: "task-1-s2",
              position: 2,
              title: "接入登录页",
              status: "queued",
              session_id: "sess-2",
              executor_model: { provider: "zhipu", model: "glm-5.3" },
            }),
          ],
        }),
      },
    });
    const { container } = renderPage();
    await boardOf("task-1");
    const executorRow = await screen.findByText("Jishu Agent · 智谱 · flash");
    expect(executorRow).toHaveAttribute("data-task-executor-model");
    // 用的是任务定格的那一套（flash）：步骤卡不再各写一遍「执行：…」，任务设置里已经有（用户 2026-12-04：
    // 「很多重复信息显示…不要重复显示」）。
    expect(container.querySelector('[data-step-model="task-1-s1"]')).toBeNull();
    expect(screen.getByText("执行：Jishu Agent · 智谱 · glm-5.3")).toHaveAttribute("data-step-model", "task-1-s2");
    expect(screen.getByText("Jishu Agent · 智谱 · glm-5.3")).toBeInTheDocument();
    expect(container.querySelector("[data-step-model]")).not.toBeNull();
  });

  it("同一件事不写两遍：详情里不再写任务标题；项目范围只有这一个项目时步骤卡不写「项目：」；最新一批不画状态徽标、前面的批次照画", async () => {
    //（用户 2026-12-04：「很多重复信息显示，比如标题，需要你处理，这些优化下，不要重复显示」）
    const scoped = makeTask({ project_scope: ["D:\\work\\jishu-hub"] });
    installBackend(invokeMock, {
      tasks: [scoped],
      details: {
        "task-1": makeDetail({
          task: scoped,
          steps: [
            makeStep({ id: "task-1-s1", position: 1, batch_no: 1, status: "completed", session_id: null }),
            makeStep({ id: "task-1-s2", position: 2, batch_no: 2, title: "接入登录页", status: "running", session_id: "sess-2" }),
          ],
          batches: [makeBatch({ status: "done" }), makeBatch({ no: 2, instruction: "补第二版", status: "active" })],
        }),
      },
    });
    renderPage({ focusTask: { taskId: "task-1", key: 1 } });
    await boardOf("task-1");
    const board = document.querySelector('[data-task-view="board"]') as HTMLElement;
    // 标题在标题栏的任务条里；看板正文里没有第二遍。
    expect(within(board).queryByText("给登录页加验证码")).toBeNull();
    // 任务设置里已经写着这个项目：两张步骤卡不再各写一遍「项目：…」。
    expect(within(board).getAllByTitle("D:\\work\\jishu-hub").length).toBe(1);
    expect(within(board).queryByText(/^项目：/)).toBeNull();
    // 最新一批（第 2 批）的状态和任务状态是同一个写点写出来的、永远一样：不画徽标；
    // 前面的第 1 批是它当时的状态，和现在的任务状态不是一回事：照画。
    expect(document.querySelector('[data-batch-toggle="2"]')!.textContent).not.toContain("进行中");
    expect(document.querySelector('[data-batch-toggle="1"]')!.textContent).toContain("已完成");
  });

  it("步骤的项目和任务设置里写的不是同一件事（范围不限、或范围里有好几个项目）：步骤卡照写「项目：」", async () => {
    const unlimited = makeTask({ project_scope: [] });
    installBackend(invokeMock, {
      tasks: [unlimited],
      details: { "task-1": makeDetail({ task: unlimited, steps: [makeStep({ session_id: null })] }) },
    });
    renderPage({ focusTask: { taskId: "task-1", key: 1 } });
    await boardOf("task-1");
    expect(await screen.findByText(/^项目：/)).toBeInTheDocument();
  });

  it("旧任务（没有定格执行模型）：详情写「跟随聊天页的激活模型」，步骤卡不出「执行：」这一行", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": allStatusesDetail() } });
    const { container } = renderPage();
    await boardOf("task-1");
    expect(await screen.findByText("Jishu Agent · 跟随聊天页的激活模型")).toHaveAttribute("data-task-executor-model");
    expect(container.querySelector("[data-step-model]")).toBeNull();
  });

  it("步骤出状况后分派者看过：处理卡上多一行「分派者的判断」（公司实测反馈轮第 9 条后半、第 14 条）", async () => {
    // v0.10.2 需求15 批次02 起，「分派者的判断」读步骤上的「停下的说明」（stop_note，主会话请你定的时候
    // by === "lead"），不再翻时间线里最新一条处置事件——事件照旧写，卡上那行取的是说明那一句。
    const blocked = makeStep({
      status: "blocked",
      attention: "blocked",
      stop_note: { kind: "lead_escalated", text: "步骤 1「写验证码组件」主会话看过，认为要你来定：口令只有用户有", suggestion: null, by: "lead", at: 2 },
    });
    const task = makeTask({ status: "attention", attention_steps: 1 });
    installBackend(invokeMock, {
      tasks: [task],
      details: {
        "task-1": makeDetail({
          task,
          steps: [blocked],
          events: [
            { seq: 1, task_id: "task-1", step_id: blocked.id, at: 1, kind: "step_blocked", text: "步骤 1「写验证码组件」受阻，需要你决定：用哪个口令" },
            {
              seq: 2,
              task_id: "task-1",
              step_id: blocked.id,
              at: 2,
              kind: "step_auto_escalated",
              text: "步骤 1「写验证码组件」受阻后分派者看过，认为需要你来决定：口令只有用户有",
            },
          ],
        }),
      },
    });
    const { container } = renderPage();
    await boardOf("task-1");
    // 时间线里也有处置那句话，所以按处理卡上的那一行找。
    await waitFor(() =>
      expect(container.querySelector("[data-dispatcher-note]")).toHaveTextContent("主会话看过，认为要你来定"),
    );
    const note = container.querySelector("[data-dispatcher-note]") as HTMLElement;
    expect(note).toHaveAttribute("data-dispatcher-note", blocked.id);
    expect(note).toHaveTextContent("分派者的判断：");
    expect(container.querySelector("[data-attention-step-id]")).not.toBeNull();
  });

  it("详情读不到：页面内提示 + 重试，不弹窗", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: {} });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /给登录页加验证码/ }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("任务详情读取失败：任务不存在");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(argsOf(invokeMock, "command_center_get_task")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_get_task")).toHaveLength(2));
  });

  it("focusTask：带着任务 id 打开时直接选中它；换一个请求重新聚焦", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "另一个任务" })],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: makeTask({ id: "task-2", title: "另一个任务" }) }) },
    });
    const { rerender } = renderPage({ focusTask: { taskId: "task-2", key: 1 } });
    await boardOf("task-2");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-2" }]);

    rerender(
      <CommandCenterPage
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
        focusTask={{ taskId: "task-1", key: 2 }}
      />,
    );
    await boardOf("task-1");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-2" }, { taskId: "task-1" }]);
  });

  it("PT-F10 带着任务和「看板」进指挥台：不用点页签，直接落在那个任务的看板；页面开着时再来一次也回看板；不带「看板」的请求仍是会话页签（装包后补充调整，用户：「点击后进入任务看板页面」）", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "另一个任务" })],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: makeTask({ id: "task-2", title: "另一个任务" }) }) },
    });
    // 刚进页面（在任务面板上点了「进入任务看板」）：右栏直接是这个任务的看板，会话页签不在。
    const { rerender, unmount } = renderPage({ focusTask: { taskId: "task-2", key: 1, view: "board" } });
    await waitFor(() =>
      expect(document.querySelector('[data-task-id="task-2"][data-task-view="board"]')).not.toBeNull(),
    );
    expect(getViewMode()).toBe("board");
    expect(document.querySelector('[data-task-view="chat"]')).toBeNull();

    // 人切到了会话页签，又去面板上点了一次「进入任务看板」（页面还开着，是一次新的请求）：回到看板。
    act(() => setViewMode("chat"));
    await waitFor(() => expect(document.querySelector('[data-task-id="task-2"][data-task-view="chat"]')).not.toBeNull());
    rerender(
      <CommandCenterPage
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
        focusTask={{ taskId: "task-2", key: 2, view: "board" }}
      />,
    );
    await waitFor(() =>
      expect(document.querySelector('[data-task-id="task-2"][data-task-view="board"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-task-view="chat"]')).toBeNull();

    // 不带「看板」的请求（左栏入口、空态里的「打开指挥台」）：落点照旧，是会话页签。
    unmount();
    renderPage({ focusTask: { taskId: "task-1", key: 3 } });
    await waitFor(() => expect(document.querySelector('[data-task-id="task-1"][data-task-view="chat"]')).not.toBeNull());
    expect(getViewMode()).toBe("chat");
    expect(document.querySelector('[data-task-view="board"]')).toBeNull();
  });

  it("需求18：带着「会话」页签的请求（悬浮窗恢复）进指挥台——停在会话页；页面开着停在看板时再来一次，也拉回会话页", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": makeDetail() } });
    const { rerender } = renderPage({ focusTask: { taskId: "task-1", key: 1, view: "board" } });
    await waitFor(() => expect(document.querySelector('[data-task-id="task-1"][data-task-view="board"]')).not.toBeNull());
    // 页面开着、正停在看板：任务主会话的悬浮窗点了「恢复」（view: "chat" 的请求）——
    // 拉回会话页签，选中的还是这个任务（确认79：停在「会话」页）。
    rerender(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 2, view: "chat" }} />);
    await waitFor(() => expect(document.querySelector('[data-task-id="task-1"][data-task-view="chat"]')).not.toBeNull());
    expect(getViewMode()).toBe("chat");
    expect(document.querySelector('[data-task-view="board"]')).toBeNull();
  });

  it("任务详情分块：要做成什么 / 验收标准在主体；设置（项目范围 / 审批方式 / 分派模型 / 执行智能体）收在同一块，动态跟在它后面", async () => {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": allStatusesDetail() } });
    const { container } = renderPage({ focusTask: { taskId: "task-1", key: 1 } });
    await showBoard("task-1");
    await screen.findByText(/给登录页加图形验证码\s+并补上测试/);

    const info = container.querySelector("[data-detail-info]") as HTMLElement;
    const settings = container.querySelector("[data-task-settings]") as HTMLElement;
    expect(info).not.toBeNull();
    expect(settings).not.toBeNull();
    expect(within(info).getByText("要做成什么")).toBeInTheDocument();
    expect(within(info).getByText("验收标准")).toBeInTheDocument();
    for (const label of ["项目范围", "审批方式", "分派模型", "执行智能体"]) {
      expect(within(settings).getByText(label), label).toBeInTheDocument();
    }
    expect(within(settings).queryByText("要做成什么")).toBeNull();
    // 审批方式在窄栏里竖排。
    expect(within(settings).getByRole("radiogroup", { name: "审批方式" })).toHaveAttribute("data-tier-layout", "stacked");
    // 动态排在设置块后面（两栏时在同一栏，窄屏时在最后）。
    const log = screen.getByRole("log");
    expect(settings.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("新建表单：按钮跟着输入框（和目标、验收标准同在左栏，排在它们后面）；窄屏一栏时排到最后", async () => {
    installBackend(invokeMock, { tasks: [] });
    renderPage();
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    await showBoardWithoutTask();
    const goal = await screen.findByRole("textbox", { name: "要做成什么" });
    const form = goal.closest('[data-create-layout="create-task"]') as HTMLElement;
    const start = screen.getByRole("button", { name: "开始任务" });
    // 按钮和两个输入框同在左栏那一层里（用户：「开始和取消按钮悬浮在左下角了，离着输入区域太远了」）。
    const leftColumn = goal.closest(".contents") as HTMLElement;
    expect(leftColumn).not.toBeNull();
    expect(leftColumn).toContainElement(screen.getByRole("textbox", { name: "验收标准" }));
    expect(leftColumn).toContainElement(start);
    expect(leftColumn).toContainElement(screen.getByRole("button", { name: "取消" }));
    // 右栏那一层里没有按钮。
    const rightColumn = form.querySelector('[aria-label="项目范围"]')?.closest(".contents") as HTMLElement;
    expect(rightColumn).not.toBe(leftColumn);
    expect(rightColumn).not.toContainElement(start);
    // 窄屏（两栏层拆开）时的先后：目标 1、验收 2、范围 3、审批 4、模型 5、执行者 6、按钮 7。
    const orderOf = (el: Element | null | undefined) => {
      const cls = typeof el?.className === "string" ? el.className : "";
      // 只认窄屏的 order-N（两栏的 @4xl:order-none 是另一个类名）。
      const hit = cls.split(/\s+/).find((c) => /^order-\d+$/.test(c));
      return hit ? hit.slice("order-".length) : null;
    };
    // 左栏：目标 1、验收 2、按钮 7；右栏：范围 3 … 执行者 6。
    expect(orderOf(leftColumn.firstElementChild)).toBe("1");
    expect(orderOf(leftColumn.children[1])).toBe("2");
    expect(orderOf(leftColumn.lastElementChild)).toBe("7");
    expect(orderOf(rightColumn?.firstElementChild)).toBe("3");
    expect(orderOf(rightColumn?.lastElementChild)).toBe("6");
  });
});

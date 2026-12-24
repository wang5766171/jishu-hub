/**
 * 任务详情（v0.10.0 需求2）：审批档切换、步骤动作（打断 / 推进 / 重试 / 跳过）、
 * 两段式取消、重新分派、进入会话、分派者对话、动态。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentContext } from "@/agents/AgentContext";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { getViewMode } from "@/features/command-center/command-center-view";
import { openCreateFormUi } from "@/features/command-center/__fixtures__/open-create-form";
import { makeBatch, makeDetail, makeEvent, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import type { CommandCenterStep, StepStatus, TaskDetail } from "@/features/command-center/types";
import { resetCenterViewForTests, setViewMode } from "@/features/command-center/command-center-view";
import { streamStore } from "@/hooks/use-stream-store";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
// 产物中心（会话页那一个面板）读文件走的是 Tauri 原生的 invoke：也接到同一个替身上，才看得到它读了哪个文件。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

// 会话页签里挂的是常规会话页（2400 行、绑着一堆全局状态）：换成只画记号的替身，核对的是「数据源怎么给」
// （哪条会话、哪个目录、藏不藏左栏、智能体上下文是谁）。没选任务时会话页签里是发起页（常规新会话页 + 发起适配，
// 第八轮反馈第 3 条）：那一屏用只照发起适配画的替身。
vi.mock("@/pages/chat-page", async () => {
  const { useContext } = await import("react");
  const { AgentContext } = await import("@/agents/AgentContext");
  const { StartPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return {
    ChatPage: (props: {
      currentProject: { path: string } | null;
      hideSidebar?: boolean;
      navigateToSession?: string | null;
      startAdapter?: import("@/features/chat-core/start-composer-adapter").StartComposerAdapter;
    }) => {
      // Hook 放在提前返回之前（下面有「带着发起适配就只画发起页」的分支）
      const agent = useContext(AgentContext);
      if (props.startAdapter) return <StartPageStub adapter={props.startAdapter} />;
      return (
        <div
          data-testid="chat-page"
          data-session={props.navigateToSession ?? ""}
          data-hide-sidebar={String(Boolean(props.hideSidebar))}
          data-project={props.currentProject?.path ?? ""}
          data-agent={agent.chatAgentId ?? ""}
        />
      );
    },
  };
});

// 智能体头像：真的 AgentLogo 要主题提供者，这里换成只画记号的替身（图标有没有接上靠记号核对）。
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));

const CONFIRM = "再点一次确认";

// 用例末尾让点击触发的动作（异步）在 act 作用域里落定，避免状态更新落在 act 之外。
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

function detailWith(steps: CommandCenterStep[], task: Partial<ReturnType<typeof makeTask>> = {}): TaskDetail {
  return makeDetail({
    steps,
    task: makeTask({
      total_steps: steps.length,
      completed_steps: steps.filter((step) => step.status === "completed").length,
      ...task,
    }),
  });
}

type BackendData = NonNullable<Parameters<typeof installBackend>[1]>;

async function openDetail(steps: CommandCenterStep[], extra: BackendData = {}) {
  const onOpenSession = vi.fn();
  installBackend(invokeMock, {
    ...extra,
    tasks: [makeTask()],
    details: { "task-1": detailWith(steps), ...extra.details },
  });
  const { container } = render(
    <CommandCenterPage onBack={vi.fn()} onOpenSession={onOpenSession} focusTask={{ taskId: "task-1", key: 1 }} />,
  );
  await showBoard("task-1");
  await waitFor(() => expect(container.querySelector("li[data-step-id]")).not.toBeNull());
  const card = (id: string) => {
    const el = container.querySelector(`li[data-step-id="${id}"]`);
    if (!el) throw new Error(`no step card ${id}`);
    return el as HTMLElement;
  };
  return { card, onOpenSession, container };
}

describe("任务详情：审批档", () => {
  beforeEach(() => installBackend(invokeMock));

  it("三选一的分组控件，当前档高亮；点别的档 → set_tier；点当前档不发请求", async () => {
    await openDetail([makeStep()]);
    const group = screen.getByRole("radiogroup", { name: "审批方式" });
    expect(within(group).getByRole("radio", { name: "全托管" })).toHaveAttribute("aria-checked", "true");

    // 点当前档：不发请求。
    fireEvent.click(within(group).getByRole("radio", { name: "全托管" }));
    expect(argsOf(invokeMock, "command_center_set_tier")).toEqual([]);

    fireEvent.click(within(group).getByRole("radio", { name: "智能审核" }));
    expect(argsOf(invokeMock, "command_center_set_tier")).toEqual([{ taskId: "task-1", tier: "smart_review" }]);
    await waitFor(() =>
      expect(within(group).getByRole("radio", { name: "智能审核" })).toHaveAttribute("aria-checked", "true"),
    );

    fireEvent.click(within(group).getByRole("radio", { name: "人工审核" }));
    expect(argsOf(invokeMock, "command_center_set_tier")[1]).toEqual({ taskId: "task-1", tier: "manual_review" });
    await settle();
  });

  it("改档失败：页面内提示，档位退回", async () => {
    await openDetail([makeStep()], {
      fail: { command_center_set_tier: "任务已取消，不能再改审批档" },
    });
    const group = screen.getByRole("radiogroup", { name: "审批方式" });

    fireEvent.click(within(group).getByRole("radio", { name: "智能审核" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("任务已取消，不能再改审批档");
    await waitFor(() =>
      expect(within(group).getByRole("radio", { name: "全托管" })).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("任务详情：步骤动作", () => {
  beforeEach(() => installBackend(invokeMock));

  it("执行中的步骤：进入会话、打断（两段式）、推进；没有重试 / 跳过", async () => {
    const { card, onOpenSession } = await openDetail([makeStep()]);
    const el = card("task-1-s1");
    expect(within(el).getByRole("button", { name: "进入会话" })).toBeInTheDocument();
    expect(within(el).getByRole("button", { name: "打断" })).toBeInTheDocument();
    expect(within(el).getByRole("button", { name: "推进" })).toBeInTheDocument();
    expect(within(el).queryByRole("button", { name: "重试" })).toBeNull();
    expect(within(el).queryByRole("button", { name: "跳过" })).toBeNull();

    // 打断：第一次只进入待确认态（变成危险样式 +「再点一次确认」），不发命令。
    fireEvent.click(within(el).getByRole("button", { name: "打断" }));
    expect(argsOf(invokeMock, "command_center_interrupt_step")).toEqual([]);
    const confirm = within(el).getByRole("button", { name: CONFIRM });
    expect(confirm).toBeInTheDocument();
    fireEvent.click(confirm);
    expect(argsOf(invokeMock, "command_center_interrupt_step")).toEqual([{ stepId: "task-1-s1" }]);

    // 进入会话：把项目路径、会话号、执行智能体交给 App（打断做完按钮恢复可用）。
    const enter = within(el).getByRole("button", { name: "进入会话" });
    await waitFor(() => expect(enter).not.toBeDisabled());
    fireEvent.click(enter);
    expect(onOpenSession).toHaveBeenCalledWith("D:\\work\\jishu-hub", "sess-1", "jishu-self");
    await settle();
  });

  it("步骤单独指定了智能体 → 进入会话时带上它", async () => {
    const { card, onOpenSession } = await openDetail([makeStep({ agent_id: "claude_code" })]);
    fireEvent.click(within(card("task-1-s1")).getByRole("button", { name: "进入会话" }));
    expect(onOpenSession).toHaveBeenCalledWith("D:\\work\\jishu-hub", "sess-1", "claude_code");
    await settle();
  });

  it("推进：点开输入行，把写的那句话发出去；空话不发并页面内提示", async () => {
    const { card } = await openDetail([makeStep()]);
    const el = card("task-1-s1");
    expect(within(el).queryByRole("textbox")).toBeNull();

    fireEvent.click(within(el).getByRole("button", { name: "推进" }));
    const input = within(el).getByRole("textbox", { name: "推进" });
    // 空话：不发。
    fireEvent.click(within(el).getByRole("button", { name: "发送" }));
    expect(await within(el).findByRole("alert")).toHaveTextContent("推进时要写一句话");
    expect(argsOf(invokeMock, "command_center_advance_step")).toEqual([]);

    fireEvent.change(input, { target: { value: "  继续写测试  " } });
    fireEvent.click(within(el).getByRole("button", { name: "发送" }));
    expect(argsOf(invokeMock, "command_center_advance_step")).toEqual([
      { stepId: "task-1-s1", message: "继续写测试" },
    ]);
    // 发出去后输入行收起。
    await waitFor(() => expect(within(el).queryByRole("textbox")).toBeNull());
  });

  it("回车也能发送", async () => {
    const { card } = await openDetail([makeStep()]);
    const el = card("task-1-s1");
    fireEvent.click(within(el).getByRole("button", { name: "推进" }));
    const input = within(el).getByRole("textbox", { name: "推进" });
    fireEvent.change(input, { target: { value: "换个思路" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(argsOf(invokeMock, "command_center_advance_step")).toEqual([
      { stepId: "task-1-s1", message: "换个思路" },
    ]);
    await settle();
  });

  it("推进失败（后端拒绝）：页面内提示后端的原话", async () => {
    const { card } = await openDetail([makeStep()], {
      fail: { command_center_advance_step: "没能把这句话送到执行者：会话已结束" },
    });
    const el = card("task-1-s1");
    fireEvent.click(within(el).getByRole("button", { name: "推进" }));
    fireEvent.change(within(el).getByRole("textbox", { name: "推进" }), { target: { value: "继续" } });
    fireEvent.click(within(el).getByRole("button", { name: "发送" }));
    expect(await within(el).findByRole("alert")).toHaveTextContent("没能把这句话送到执行者：会话已结束");
  });

  it("停住 / 受阻 / 失败的步骤：推进 + 重试 + 跳过（两段式），没有打断", async () => {
    const { card } = await openDetail([
      makeStep({ id: "s-int", position: 1, status: "interrupted", session_id: "sess-old" }),
      makeStep({ id: "s-blk", position: 2, status: "blocked", error: "需要你决定用哪个库", session_id: null }),
      makeStep({ id: "s-fail", position: 3, status: "failed", error: "测试没过" }),
    ]);
    for (const id of ["s-int", "s-blk", "s-fail"]) {
      const el = card(id);
      expect(within(el).getByRole("button", { name: "推进" }), id).toBeInTheDocument();
      expect(within(el).getByRole("button", { name: "重试" }), id).toBeInTheDocument();
      expect(within(el).getByRole("button", { name: "跳过" }), id).toBeInTheDocument();
      expect(within(el).queryByRole("button", { name: "打断" }), id).toBeNull();
    }
    // 失败原因显示在卡片上。
    expect(within(card("s-blk")).getByText("需要你决定用哪个库")).toBeInTheDocument();

    fireEvent.click(within(card("s-int")).getByRole("button", { name: "重试" }));
    expect(argsOf(invokeMock, "command_center_retry_step")).toEqual([{ stepId: "s-int" }]);

    // 跳过是两段式。
    fireEvent.click(within(card("s-blk")).getByRole("button", { name: "跳过" }));
    expect(argsOf(invokeMock, "command_center_skip_step")).toEqual([]);
    fireEvent.click(within(card("s-blk")).getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_skip_step")).toEqual([{ stepId: "s-blk" }]);

    // 没有会话的步骤不显示「进入会话」。
    expect(within(card("s-blk")).queryByRole("button", { name: "进入会话" })).toBeNull();
    await settle();
  });

  it("带着注意标记却不在运行的步骤：同样给 推进 / 重试 / 跳过", async () => {
    const { card } = await openDetail([makeStep({ status: "interrupted", attention: "stuck", suspected_stuck: true })]);
    const el = card("task-1-s1");
    expect(within(el).getByText("疑似卡住")).toBeInTheDocument();
    expect(within(el).getByRole("button", { name: "推进" })).toBeInTheDocument();
    expect(within(el).getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(within(el).getByRole("button", { name: "跳过" })).toBeInTheDocument();
  });

  it("其余状态的步骤（排队中 / 就绪 / 已完成 / 已跳过 / 已取消）：没有动作，有会话才有进入会话", async () => {
    const idle: StepStatus[] = ["queued", "ready", "completed", "skipped", "cancelled"];
    const { card } = await openDetail(
      idle.map((status, index) =>
        makeStep({ id: `s-${status}`, position: index + 1, status, session_id: status === "completed" ? "sess-done" : null }),
      ),
    );
    for (const status of idle) {
      const el = card(`s-${status}`);
      for (const name of ["打断", "推进", "重试", "跳过"]) {
        expect(within(el).queryByRole("button", { name }), `${status} ${name}`).toBeNull();
      }
      // 没有会话号的步骤不显示「进入会话」（已完成的那个带会话号，见下）。
      if (status !== "completed") {
        expect(within(el).queryByRole("button", { name: "进入会话" }), `${status} 进入会话`).toBeNull();
      }
    }
    expect(within(card("s-completed")).getByRole("button", { name: "进入会话" })).toBeInTheDocument();
    expect(within(card("s-completed")).getByText("已完成")).toBeInTheDocument();
  });

  it("步骤区底部「追加步骤」（加号由图标承担）：进行中点开表单、保存走 command_center_append_step；分派中置灰写明原因（v0.10.2 需求15 第 2 条）", async () => {
    const steps = [
      makeStep({ id: "task-1-s1", status: "queued", session_id: null }),
      makeStep({ id: "task-1-s2", position: 2, status: "running", session_id: "sess-2" }),
    ];
    const view = await openDetail(steps);
    fireEvent.click(screen.getByRole("button", { name: "追加步骤" }));
    const editor = view.container.querySelector('[data-step-editor="append"]') as HTMLElement;
    expect(editor).not.toBeNull();
    fireEvent.change(editor.querySelector("[data-step-editor-title]")!, { target: { value: "补一份说明文档" } });
    fireEvent.change(editor.querySelector("[data-step-editor-instruction]")!, { target: { value: "把这次的改动写成文档" } });
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    await waitFor(() => expect(argsOf(invokeMock, "command_center_append_step")).toHaveLength(1));
    expect(argsOf(invokeMock, "command_center_append_step")[0]).toMatchObject({
      taskId: "task-1",
      title: "补一份说明文档",
      instruction: "把这次的改动写成文档",
      // 任务限定了项目范围：默认主项目。
      project: "D:\\work\\jishu-hub",
    });
    cleanup();

    // 分派中：按钮置灰、写明原因，点不开。
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "dispatching" })],
      details: { "task-1": detailWith(steps, { status: "dispatching" }) },
    });
    const second = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    await waitFor(() => expect(second.container.querySelector("li[data-step-id]")).not.toBeNull());
    const blocked = screen.getByRole("button", { name: "追加步骤" });
    expect(blocked).toBeDisabled();
    expect(screen.getByText("等主智能体出完方案")).toBeInTheDocument();
    fireEvent.click(blocked);
    expect(second.container.querySelector('[data-step-editor="append"]')).toBeNull();
  });
});

describe("任务详情：任务级动作", () => {
  beforeEach(() => installBackend(invokeMock));

  it("取消任务是两段式：点一次不取消，点两次才取消", async () => {
    await openDetail([makeStep()]);
    fireEvent.click(screen.getByRole("button", { name: "取消任务" }));
    expect(argsOf(invokeMock, "command_center_cancel_task")).toEqual([]);
    expect(screen.queryByRole("button", { name: "取消任务" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_cancel_task")).toEqual([{ taskId: "task-1" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    await settle();
  });

  it("取消失败：页面内提示", async () => {
    await openDetail([makeStep()], { fail: { command_center_cancel_task: "boom" } });
    fireEvent.click(screen.getByRole("button", { name: "取消任务" }));
    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });

  it("重新分派：页面内输入一行 + 两段式确认；空话不发", async () => {
    await openDetail([makeStep()]);
    expect(screen.queryByRole("textbox", { name: "调整要求" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新分派" }));
    const input = screen.getByRole("textbox", { name: "调整要求" });

    // 空话：两段式确认也不发。
    fireEvent.click(screen.getByRole("button", { name: "按这句话重新分派" }));
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    expect(await screen.findByText("请写一句调整要求")).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([]);

    fireEvent.change(input, { target: { value: "先只做登录页" } });
    fireEvent.click(screen.getByRole("button", { name: "按这句话重新分派" }));
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([
      { taskId: "task-1", instruction: "先只做登录页" },
    ]);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "调整要求" })).toBeNull());
  });

  it("重新分派表单的「取消」是描边按钮；点了收起、不发请求（v0.10.1 需求1 A2-3）", async () => {
    await openDetail([makeStep()]);
    fireEvent.click(screen.getByRole("button", { name: "重新分派" }));
    fireEvent.change(screen.getByRole("textbox", { name: "调整要求" }), { target: { value: "先只做登录页" } });
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(cancel).toHaveAttribute("data-variant", "outline");

    fireEvent.click(cancel);
    expect(screen.queryByRole("textbox", { name: "调整要求" })).toBeNull();
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([]);
  });

  it("已取消的任务：没有重新分派 / 取消任务，审批档不可改", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "cancelled" })],
      details: { "task-1": detailWith([makeStep({ status: "cancelled", session_id: null })], { status: "cancelled" }) },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    await screen.findByText(/给登录页加图形验证码\s+并补上测试/);
    expect(screen.queryByRole("button", { name: "取消任务" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新分派" })).toBeNull();
    expect(screen.getByRole("radio", { name: "智能审核" })).toBeDisabled();
  });

  it("还没有步骤（分派中）：显示说明而不是步骤卡片", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "dispatching", total_steps: 0 })],
      details: { "task-1": makeDetail({ steps: [], task: makeTask({ status: "dispatching", total_steps: 0 }) }) },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    expect(await screen.findByText("分派者正在拆分步骤，方案出来后会立即执行。")).toBeInTheDocument();
  });
});

describe("任务详情：会话页签 = 常规会话页 + 动态（v0.10.0 公司实测反馈轮装包后第二轮）", () => {
  beforeEach(() => {
    resetCenterViewForTests();
    installBackend(invokeMock);
  });
  afterEach(() => {
    cleanup();
    resetCenterViewForTests();
  });

  const LEAD = {
    task_id: "task-1",
    session_id: "lead-session-1",
    project_path: "C:\\hub\\command-center\\dispatcher",
    project_encoded: "c--hub-command-center-dispatcher",
    agent_id: "agent-lead",
  };

  // 智能体上下文（真件）：会话区当前选的是 jishu-self；分派者用的是 agent-lead。
  const AGENTS_BASE = {
    agents: [],
    chatAgentId: "jishu-self",
    chatAgent: null,
    manageAgentId: null,
    manageAgent: null,
    chatCapabilities: null,
    setChatAgent: vi.fn(),
    setManageAgent: vi.fn(),
    refreshHealth: async () => {},
    healthLoading: false,
  };
  async function openWithAgents(extra: BackendData = {}) {
    installBackend(invokeMock, { tasks: [makeTask()], details: { "task-1": detailWith([makeStep()]) }, ...extra });
    render(
      <AgentContext.Provider value={AGENTS_BASE}>
        <CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />
      </AgentContext.Provider>,
    );
    // 进来默认就是会话：等任务的详情挂上来即可。
    await waitFor(() => expect(document.querySelector("[data-task-view]")).not.toBeNull());
  }

  it("切到会话：问后端分派者会话在哪儿 → 常规会话页（藏左栏）看那条会话；智能体上下文 = 分派者，不是会话区的", async () => {
    await openWithAgents({ leadSessions: { "task-1": LEAD } });
    // 进来就是会话页签：一挂上就问分派者会话在哪儿。
    expect(argsOf(invokeMock, "command_center_lead_session")).toEqual([{ taskId: "task-1" }]);
    // 等详情挂上后的那几条效果落定：人切页签总在它之后，这里也一样。
    await settle();
    act(() => setViewMode("chat"));
    const host = await screen.findByTestId("chat-page");
    expect(host).toHaveAttribute("data-session", "lead-session-1");
    expect(host).toHaveAttribute("data-hide-sidebar", "true");
    expect(host).toHaveAttribute("data-project", "C:\\hub\\command-center\\dispatcher");
    expect(host).toHaveAttribute("data-agent", "agent-lead");
    expect(argsOf(invokeMock, "command_center_lead_session")).toEqual([{ taskId: "task-1" }]);
    expect(document.querySelector("[data-lead-conversation='lead-session-1']")).not.toBeNull();
  });

  // 2026-12-01 公司实测：2560 宽的屏上，会话页签里的会话页只占中间一窄条（外面套着看板那层「限宽 1536 +
  // 居中 + 边距」的壳，上面还叠着一行表头），用户：「应该和常规会话页面一模一样，感觉被……挤到了中间，导致变形了」。
  it("会话页原样铺满这一栏：会话页和主栏之间没有限宽 / 居中 / 边距的壳，上面也不另起表头", async () => {
    await openWithAgents({ leadSessions: { "task-1": LEAD } });
    await showBoard("task-1");
    expect(document.querySelector('[data-task-view="board"] [data-task-actions="running"]')).not.toBeNull();
    act(() => setViewMode("chat"));
    const host = await screen.findByTestId("chat-page");
    const conversation = host.parentElement;
    const view = conversation?.parentElement;
    expect(conversation).toHaveAttribute("data-lead-conversation", "lead-session-1");
    // 会话页外面不再套任何壳（「发起任务的第一句话」的投影画在会话页的消息列表里，不另起一层）：
    // 往上到主栏只隔这两层；两层都不限宽、不居中、不留边距，会话页跟着主栏有多宽铺多宽。
    expect(view).toHaveAttribute("data-task-view", "chat");
    expect(view?.parentElement?.tagName).toBe("MAIN");
    for (const layer of [conversation!, view!]) {
      expect(layer.className).not.toMatch(/max-w-|mx-auto|\bpx-|\bpy-|\bmt-/);
    }
    // 表头（任务名 + 重新分派 / 取消任务）不再压在会话页上面：它在看板和标题栏的任务条里。
    expect(view?.firstElementChild).toBe(conversation);
    expect(document.querySelector('[data-task-view="chat"] h2')).toBeNull();
    expect(document.querySelector('[data-task-view="chat"] [data-task-actions]')).toBeNull();
    // 源码守卫：会话页签这一支不再套看板的壳、不再渲染表头。
    const page = readFileSync(join(__dirname, "..", "features", "command-center", "components", "task-detail.tsx"), "utf-8");
    const chatBranch = page.slice(page.indexOf('if (viewMode === "chat")'), page.indexOf('data-task-view="board"'));
    expect(chatBranch.length).toBeGreaterThan(0);
    expect(chatBranch).not.toContain("max-w-");
    expect(chatBranch).not.toContain("{header}");
  });

  it("看板的滚动区和会话页的滚动区都常留着滚动条的位置（两边的内容列才同宽）", () => {
    // 装包后第五轮反馈 CC-S1：看板内容列和会话页的会话列左右缘对齐。会话页的滚动区留着滚动条的位置（需求1 B2-3），
    // 列按 70% 算宽度时底数扣掉了滚动条；看板这边不扣，右缘就差一条滚动条的宽度（2026-12-11 集中测试 FB-26 量到 5.1 像素）。
    // jsdom 没有布局，量不了像素：守的是两边的滚动区写的是同一条规则；像素由场景包 FB-26 在开发实例上量。
    const detail = readFileSync(join(__dirname, "..", "features", "command-center", "components", "task-detail.tsx"), "utf-8");
    const at = detail.indexOf('data-task-view="board"');
    expect(detail.slice(Math.max(0, at - 200), at)).toContain("[scrollbar-gutter:stable]");
    const chat = readFileSync(join(__dirname, "chat-page.tsx"), "utf-8");
    expect(chat).toContain("[scrollbar-gutter:stable]");
  });

  it("没有会话：一句说明，不挂会话页（还没出方案 / 升级前建的旧任务两种说法）", async () => {
    await openWithAgents({ leadSessions: { "task-1": { ...LEAD, session_id: null } } });
    act(() => setViewMode("chat"));
    // 有步骤（已有方案）→ 旧任务的说法。
    expect(await screen.findByText("找不到这个任务主智能体的会话（可能是升级前建的任务）；新任务不受影响。")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-page")).toBeNull();
    cleanup();
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "dispatching", total_steps: 0 })],
      details: { "task-1": makeDetail({ steps: [], task: makeTask({ status: "dispatching", total_steps: 0 }) }) },
      leadSessions: { "task-1": { ...LEAD, session_id: null } },
    });
    render(
      <AgentContext.Provider value={AGENTS_BASE}>
        <CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />
      </AgentContext.Provider>,
    );
    // 等任务进来（进来默认就是会话）。
    await waitFor(() => expect(document.querySelector("[data-task-view]")).not.toBeNull());
    act(() => setViewMode("chat"));
    expect(await screen.findByText("方案还没出来，主智能体还没有自己的会话。")).toBeInTheDocument();
  });

  it("读不到：页面内提示", async () => {
    await openWithAgents({ fail: { command_center_lead_session: "任务不存在" } });
    act(() => setViewMode("chat"));
    expect(await screen.findByRole("alert")).toHaveTextContent("任务不存在");
  });

  // 2026-12-01 实测抓到：建完任务立刻切到会话页签，分派者的会话号还没解析出来——页面写「找不到这个任务主智能体
  // 的会话（可能是升级前建的任务）」，而且不再更新（只在进来那一刻读了一次），直到换任务或重进才变。
  it("刚建的任务：会话号还没出来时过一会儿再读，读到就挂上会话页；换任务后旧的补读不再干扰", async () => {
    let reads = 0;
    // 进来默认就是会话页签：第一次读（读到空）和 1.5 秒后的补读都发生在挂上之后——假计时器要在挂之前就装好
    //（让它跟着真实时间走，等详情的轮询才不会被假计时器卡住）。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openWithAgents({ leadSessions: { "task-1": () => (reads++ === 0 ? { ...LEAD, session_id: null } : LEAD) } });
      act(() => setViewMode("chat"));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(reads).toBe(1);
      expect(screen.queryByTestId("chat-page")).toBeNull();
      // 假计时器下不能再用 findBy*（它靠真计时器轮询）：读完那一拍直接查
      expect(screen.getByText("找不到这个任务主智能体的会话（可能是升级前建的任务）；新任务不受影响。")).toBeInTheDocument();

      // 1.5 秒后再读：会话号出来了 → 会话页出现
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(reads).toBe(2);
      expect(screen.getByTestId("chat-page")).toHaveAttribute("data-session", "lead-session-1");
      // 读到了就不再反复读
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("常规会话页本身带「藏左栏」的开关，对话区原样（源码）", () => {
    const page = readFileSync(join(__dirname, "chat-page.tsx"), "utf-8");
    expect(page).toContain("hideSidebar?: boolean;");
    expect(page).toContain("{!hideSidebar && (");
    const lead = readFileSync(join(__dirname, "..", "features", "command-center", "components", "lead-conversation.tsx"), "utf-8");
    expect(lead).toContain("<ChatPage");
    expect(lead).toContain("hideSidebar");
    expect(lead).toContain("navigateToSession={session_id}");
  });

  it("动态：按先后列出后端给的文字", async () => {
    await openDetail([makeStep()], {
      details: {
        "task-1": makeDetail({
          steps: [makeStep()],
          events: [
            { seq: 2, task_id: "task-1", step_id: null, at: 1_764_400_060_000, kind: "b", text: "第二步已开始" },
            { seq: 1, task_id: "task-1", step_id: null, at: 1_764_400_000_000, kind: "a", text: "任务已创建" },
          ],
        }),
      },
    });
    const log = await screen.findByRole("log", { name: "动态" });
    const items = within(log).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("任务已创建"),
      expect.stringContaining("第二步已开始"),
    ]);
  });
});

describe("任务详情：产物区块与默认看板（v0.10.0 公司实测反馈轮第 13 条；装包后第二轮反馈）", () => {
  beforeEach(() => {
    resetCenterViewForTests();
    installBackend(invokeMock);
  });
  afterEach(() => {
    cleanup();
    resetCenterViewForTests();
  });

  const ROOT = "D:\\work\\jishu-hub";
  const A = "D:/work/jishu-hub/docs/a.md";
  const PNG = "D:/work/jishu-hub/docs/shot.png";
  const calls = (stepId: string, list: Array<{ name: string; input: Record<string, string> }>, error: string | null = null) => ({
    step_id: stepId,
    agent_id: "jishu-self",
    project_path: ROOT,
    session_id: `sess-${stepId}`,
    error,
    calls: list,
  });
  const twoBatches = () =>
    makeDetail({
      steps: [
        makeStep({ id: "task-1-s1", position: 1, batch_no: 1, title: "写文档", status: "completed", session_id: "sess-1" }),
        makeStep({ id: "task-1-s2", position: 2, batch_no: 2, title: "截图", status: "completed", session_id: "sess-2" }),
        makeStep({ id: "task-1-s3", position: 3, batch_no: 2, title: "会话丢了", status: "failed", session_id: "sess-3" }),
      ],
      batches: [makeBatch(), makeBatch({ no: 2, instruction: "再补一张截图", status: "active" })],
    });
  const artifacts = {
    "task-1": [
      calls("task-1-s1", [{ name: "write", input: { path: "docs/a.md", content: "# 标题" } }]),
      calls("task-1-s2", [{ name: "write", input: { path: "docs/shot.png", content: "..." } }]),
      calls("task-1-s3", [], "会话文件不在了"),
    ],
  };
  const fileText = (path: string) => (path.endsWith("a.md") ? "# 标题\n\n正文" : "");

  async function openBoard(extra: BackendData = {}) {
    installBackend(invokeMock, {
      tasks: [makeTask()],
      details: { "task-1": twoBatches() },
      artifacts,
      fileText,
      ...extra,
    });
    const view = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    return view;
  }

  /** 右侧栏里的产物中心（会话页那一个面板）在指挥台这一侧的外壳。 */
  const centerAside = () =>
    document.querySelector('[data-right-sidebar][data-command-center-sidebar="session.artifacts"]') as HTMLElement | null;
  const waitCenter = async () => {
    const aside = await waitFor(() => {
      const el = centerAside();
      if (!el) throw new Error("产物中心没有在右侧栏里打开");
      return el;
    });
    return aside as HTMLElement;
  };

  it("看板上步骤区下面就是产物：按批次 → 步骤 → 文件（相对路径、批次带要求、读不到会话的写明）；点文件 = 右侧栏里打开会话页的产物中心、先看它；点别的换过去；关掉最后一个标签右侧栏收起", async () => {
    //（用户 2026-12-04：「任务指挥台看板中打开产物，现在看侧边栏是一个新的样式，应该将会话的产物中心引进来进行使用，不要单独实现」）
    const { container } = await openBoard();
    expect(document.querySelector('[data-task-view="artifacts"]')).toBeNull();
    const section = (await waitFor(() => {
      const el = document.querySelector("[data-artifacts-section]");
      if (!el) throw new Error("no artifacts section");
      return el as HTMLElement;
    })) as HTMLElement;
    await waitFor(() => expect(argsOf(invokeMock, "command_center_artifacts")).toEqual([{ taskId: "task-1" }]));
    await within(section).findByText("docs/a.md");
    expect(within(section).getByText("再补一张截图")).toBeInTheDocument();
    expect(within(section).getByText("读不到这一步的会话：会话文件不在了")).toBeInTheDocument();
    expect(within(section).getByText("2 个文件")).toBeInTheDocument();
    // 步骤区在产物区前面。
    const steps = container.querySelector("[data-detail-steps]") as HTMLElement;
    expect(steps.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 没点之前右侧栏里没有产物中心；指挥台自己那套预览抽屉不再有。
    expect(centerAside()).toBeNull();
    expect(document.querySelector("[data-artifact-drawer]")).toBeNull();

    fireEvent.click(within(section).getByRole("button", { name: "docs/a.md" }));
    await waitFor(() => expect(argsOf(invokeMock, "read_text_file")).toContainEqual({ path: A }));
    // 开的是公共右侧栏外壳里的「产物中心」——会话页那一个面板（标签栏 + 预览），不是另做的一套。
    const aside = await waitCenter();
    expect(screen.getByRole("complementary", { name: "产物中心" })).toBe(aside);
    // 列表按钮的提示写「任务产出」（会话页上是「会话产出」）。
    expect(aside.querySelector('button[title="任务产出"]')).not.toBeNull();
    expect(await screen.findByRole("heading", { level: 1, name: "标题" })).toBeInTheDocument();
    const tabOf = (file: string) => aside.querySelector(`button[title="${file}"]`) as HTMLElement | null;
    expect(tabOf(A)).not.toBeNull();

    fireEvent.click(within(section).getByRole("button", { name: "docs/shot.png" }));
    await waitFor(() => expect(argsOf(invokeMock, "read_image_as_data_url")).toContainEqual({ path: PNG }));
    expect(await screen.findByRole("img")).toBeInTheDocument();
    // 两个标签都在（a.md、shot.png）。
    expect(tabOf(A)).not.toBeNull();
    expect(tabOf(PNG)).not.toBeNull();

    // 关掉最后一个标签 = 产物中心收起（右侧栏整个收掉，不留空白的一条）。
    const closeTabOf = (file: string) =>
      tabOf(file)!.parentElement!.querySelector('button[title="关闭标签"]') as HTMLElement;
    fireEvent.click(closeTabOf(PNG));
    await waitFor(() => expect(tabOf(PNG)).toBeNull());
    expect(centerAside()).not.toBeNull();
    fireEvent.click(closeTabOf(A));
    await waitFor(() => expect(centerAside()).toBeNull());
  });

  it("标题旁的按钮直接打开产物中心（默认看最新的产物）；里面的「打开文件夹」「系统默认应用打开」发的是正在看的那个文件；每行的「打开文件夹」照旧", async () => {
    const { container } = await openBoard();
    await waitFor(() => expect(argsOf(invokeMock, "command_center_artifacts")).toHaveLength(1));
    const section = container.querySelector("[data-artifacts-section]") as HTMLElement;
    fireEvent.click(container.querySelector('[data-artifact-reveal="D:/work/jishu-hub/docs/a.md"]') as HTMLElement);
    await waitFor(() => expect(argsOf(invokeMock, "reveal_in_file_manager")).toContainEqual({ path: A }));

    fireEvent.click(within(section).getByRole("button", { name: "在产物中心查看" }));
    const aside = await waitCenter();
    // 默认看最新产物（shot.png）。
    await waitFor(() => expect(argsOf(invokeMock, "read_image_as_data_url")).toContainEqual({ path: PNG }));
    fireEvent.click(within(aside).getByRole("button", { name: "更多" }));
    fireEvent.click(within(aside).getByRole("button", { name: "打开文件夹" }));
    await waitFor(() => expect(argsOf(invokeMock, "reveal_in_file_manager")).toContainEqual({ path: PNG }));
    fireEvent.click(within(aside).getByRole("button", { name: "更多" }));
    fireEvent.click(within(aside).getByRole("button", { name: "使用系统默认应用打开" }));
    await waitFor(() => expect(argsOf(invokeMock, "open_with_default_app")).toContainEqual({ path: PNG }));
  });

  it("产物中心插件停用着：产物区写明开启后才能预览，点文件不开右侧栏；每行的「打开文件夹」照常能用", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask()],
      details: { "task-1": twoBatches() },
      artifacts,
      fileText,
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "plugin_list"
        ? Promise.resolve({ plugins: [{ id: "session.artifacts", kind: "session", enabled: false }] })
        : base(cmd, args),
    );
    const { container } = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    const section = (await waitFor(() => {
      const el = document.querySelector("[data-artifacts-section]");
      if (!el) throw new Error("no artifacts section");
      return el as HTMLElement;
    })) as HTMLElement;
    expect(await within(section).findByText("产物中心插件已停用，在插件中心里开启后可以在这里预览。")).toBeInTheDocument();
    expect(within(section).queryByRole("button", { name: "在产物中心查看" })).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "docs/a.md" }));
    await settle();
    expect(centerAside()).toBeNull();
    expect(argsOf(invokeMock, "read_text_file")).toEqual([]);
    fireEvent.click(container.querySelector('[data-artifact-reveal="D:/work/jishu-hub/docs/a.md"]') as HTMLElement);
    await waitFor(() => expect(argsOf(invokeMock, "reveal_in_file_manager")).toContainEqual({ path: A }));
  });

  it("打开文件夹失败：原因写在页面上（指挥台零弹窗）", async () => {
    await openBoard({ fail: { reveal_in_file_manager: "资源管理器没有响应" } });
    const row = await waitFor(() => {
      const el = document.querySelector('[data-artifact-reveal="D:/work/jishu-hub/docs/a.md"]');
      if (!el) throw new Error("no row");
      return el as HTMLElement;
    });
    fireEvent.click(row);
    expect(await screen.findByRole("alert")).toHaveTextContent("没打开成：资源管理器没有响应");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("没有产物 → 一句空态；点「刷新」重读", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask()],
      details: { "task-1": makeDetail({ steps: [makeStep({ session_id: "sess-1" })] }) },
      artifacts: { "task-1": [calls("task-1-s1", [{ name: "read", input: { path: "a.ts" } }])] },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    expect(await screen.findByText("这个任务还没有产出文件。", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(document.querySelector("[data-artifact-file]")).toBeNull();
    const reads = () => argsOf(invokeMock, "command_center_artifacts").length;
    const before = reads();
    const section = document.querySelector("[data-artifacts-section]") as HTMLElement;
    fireEvent.click(within(section).getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("进入任务默认会话：切到看板后换一个任务，还停在看板（装包后第九轮反馈）；模式不再记在本机", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "第二个任务" })],
      details: {
        "task-1": twoBatches(),
        "task-2": makeDetail({ task: makeTask({ id: "task-2", title: "第二个任务" }), steps: [makeStep({ id: "task-2-s1", task_id: "task-2", session_id: "sess-9" })] }),
      },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await waitFor(() => expect(document.querySelector('[data-task-id="task-1"][data-task-view="chat"]')).not.toBeNull());
    await showBoard("task-1");
    expect(window.localStorage.getItem("jishu-hub.command-center.view.v1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /第二个任务/ }));
    await waitFor(() => expect(document.querySelector('[data-task-id="task-2"][data-task-view="board"]')).not.toBeNull());
    expect(document.querySelector('[data-task-view="chat"]')).toBeNull();
  });

  it("在看板上点「新建任务」：停在看板、出来的是新建表单；取消表单回到会话页签的发起框；点回原来那个任务，还停在会话页签（同一个任务再挂上来不改动页签）", async () => {
    await openBoard();
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    expect(getViewMode()).toBe("board");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    // 取消表单：什么都不选，回会话页签的新会话页（发起页）。
    await waitFor(() => expect(document.querySelector("[data-command-center-start] [data-start-page]")).not.toBeNull());
    expect(document.querySelector("[data-task-view]")).toBeNull();
    // 点回刚才那个任务：它再挂上来，页签停在会话（「新建任务」把页签切到了会话）。
    fireEvent.click(screen.getByRole("button", { name: /给登录页加验证码/ }));
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-1"]')).not.toBeNull());
    expect(document.querySelector('[data-command-center-start]')).toBeNull();
  });
});

// 「出方案改成一段」（v0.10.1，用户 2026-12-11 裁决）：这一轮结束了主智能体却没交方案（lead_no_plan），
// 任务还停在「待分派」、也没有任何步骤——看板步骤区照记录上的话说（主智能体在等用户），不能一直写
// 「分派者正在拆分步骤，方案出来后会立即执行」。
describe("任务详情：这一轮没交方案（lead_no_plan）的看板提示", () => {
  it("照记录上的话说，不写「正在拆分步骤」；没有这种记录时照旧", async () => {
    const waitingText = "主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说";
    const pendingTask = makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 });
    installBackend(invokeMock, {
      tasks: [pendingTask],
      details: {
        "task-1": makeDetail({
          steps: [],
          task: pendingTask,
          events: [makeEvent({ seq: 1 }), makeEvent({ seq: 4, kind: "lead_no_plan", text: waitingText })],
        }),
      },
    });
    const { container } = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    await waitFor(() => expect(container.textContent).toContain(waitingText));
    expect(container.textContent).not.toContain("分派者正在拆分步骤");
  });
});

// waiting_user 的那一句只在主智能体**闲着**的时候写在看板上（第二轮反馈）：人到会话页签接着说了话、
// 主智能体正在回答时，「可能在等你回答」就过时了——看板「还没有步骤」那一行回到「正在拆分步骤」；
// 这一轮结束（新的 lead_no_plan / 方案落地）自然更新。会话页签的顶上不挂这一行（出方案状态不在那里
// 显示）。会话号还没读到按「不在输出」处理（不把那句换掉）。流状态用模块级的 streamStore：主智能体的
// 流不依赖会话页签里的组件挂载。
describe("任务详情：waiting_user 的那一句让着正在输出的主智能体", () => {
  const waitingText = "主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说";

  function pendingDetail(): TaskDetail {
    return makeDetail({
      steps: [],
      task: makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 }),
      events: [makeEvent({ seq: 1 }), makeEvent({ seq: 4, kind: "lead_no_plan", text: waitingText })],
    });
  }

  beforeEach(() => {
    streamStore.forgetSession("sess-lead");
  });
  afterEach(() => {
    streamStore.forgetSession("sess-lead");
  });

  it("会话页签：主智能体闲着、在输出、输出完，顶上都不挂那一句", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 })],
      details: { "task-1": pendingDetail() },
      leadSessions: {
        "task-1": { task_id: "task-1", session_id: "sess-lead", project_path: "", project_encoded: "", agent_id: "jishu-self" },
      },
    });
    const { container } = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    // 进入指挥台默认落会话页签：主会话那一栏画出来了。
    await waitFor(() => expect(container.querySelector('[data-task-view="chat"]')).not.toBeNull());
    expect(container.querySelector("[data-plan-status]")).toBeNull();
    expect(screen.queryByText(waitingText)).toBeNull();
    act(() => {
      streamStore.start("sess-lead", null);
    });
    act(() => {
      streamStore.drop("sess-lead");
    });
    expect(container.querySelector("[data-plan-status]")).toBeNull();
    expect(screen.queryByText(waitingText)).toBeNull();
  });

  it("看板「还没有步骤」那一行：输出中回到「分派者正在拆分步骤…」，闲着照记录说", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 })],
      details: { "task-1": pendingDetail() },
      leadSessions: {
        "task-1": { task_id: "task-1", session_id: "sess-lead", project_path: "", project_encoded: "", agent_id: "jishu-self" },
      },
    });
    const { container } = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    // 只看步骤区那一行（等待文案同时合法地出现在「动态」的时间线里，不能拿整页 textContent 比）。
    const stepsLine = () => container.querySelector("[data-detail-steps]") as HTMLElement;
    await waitFor(() => expect(stepsLine().textContent).toContain(waitingText));
    act(() => {
      streamStore.start("sess-lead", null);
    });
    await waitFor(() => expect(stepsLine().textContent).toContain("分派者正在拆分步骤，方案出来后会立即执行。"));
    expect(stepsLine().textContent).not.toContain(waitingText);
    act(() => {
      streamStore.drop("sess-lead");
    });
    await waitFor(() => expect(stepsLine().textContent).toContain(waitingText));
  });

  it("会话号还没读到（读不到 / 刚选中）：按「不在输出」处理，看板上照记录说", async () => {
    // 不给 leadSessions：会话号一直是 null。就算档案库里真有一条流在跑，这一任务也不知道自己的会话号——
    // 不把那句换掉（换错了比多写一句更伤：人会以为该自己说话的时机过了）。
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 })],
      details: { "task-1": pendingDetail() },
    });
    const { container } = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    act(() => {
      streamStore.start("sess-lead", null);
    });
    const stepsLine = () => container.querySelector("[data-detail-steps]") as HTMLElement;
    await waitFor(() => expect(stepsLine().textContent).toContain(waitingText));
    expect(stepsLine().textContent).not.toContain("分派者正在拆分步骤");
  });
});

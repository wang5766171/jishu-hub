/**
 * v0.10.0 评审修复轮（`docs/v0.10.0/评审说明.md`）：R1 方案确认门、R5 全托管高风险、
 * R2 人工审核卡、R3 疑似卡住卡、R4 列表分组与删除、S7 已结束任务的操作、
 * R4-bis 任务行的项目、S2 查看指令、S3 单一告警、S6 不可用智能体、S8 项目显示名、
 * 「待确认方案」状态。全部经真实页面操作，断言落在界面与发给后端的命令上。
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { openCreateFormUi } from "@/features/command-center/__fixtures__/open-create-form";
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
afterEach(() => resetCenterViewForTests());
import { closePickers, openPicker, pickerTrigger, pickerValue } from "@/features/command-center/__fixtures__/picker-helpers";
import type { BackendData } from "@/features/command-center/__fixtures__/mock-backend";
import {
  makeDetail,
  makeProgress,
  makeRequest,
  makeStep,
  makeTask,
} from "@/features/command-center/__fixtures__/test-data";
import type { CommandCenterStep, RequestRecord, TaskDetail, TaskListItem } from "@/features/command-center/types";

const { invokeMock, chatState } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  chatState: { chatAgentId: "jishu-self", agents: [] as Array<{ id: string; display_name: string }> },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: chatState.chatAgentId, agents: chatState.agents }),
}));

// 智能体头像：真的 AgentLogo 要主题提供者，这里换成只画记号的替身（图标有没有接上靠记号核对）。
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));
// 没选任务时会话页签里是常规新会话页（发起页）：换成只照发起适配画的替身（command-center-start.test 里有发起页自己的用例）。
vi.mock("@/pages/chat-page", async () => {
  const { ChatPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return { ChatPage: ChatPageStub };
});

const CONFIRM = "再点一次确认";
const MINUTE = 60_000;

type PageProps = ComponentProps<typeof CommandCenterPage>;

/** 打开指挥台并选中一个任务（等详情出现）。 */
async function openSelected(task: TaskListItem, detail: TaskDetail, extra: BackendData = {}) {
  const onOpenSession = vi.fn();
  const props: PageProps = { onBack: vi.fn(), onOpenSession, focusTask: { taskId: task.id, key: 1 } };
  installBackend(invokeMock, { ...extra, tasks: [task], details: { [task.id]: detail } });
  const view = render(<CommandCenterPage {...props} />);
  await showBoard();
  await screen.findByText("执行智能体");
  return { ...view, onOpenSession, props };
}

const detailOf = (task: TaskListItem, steps: CommandCenterStep[], extra: Partial<TaskDetail> = {}): TaskDetail =>
  makeDetail({ task, steps, ...extra });

function queuedStep(overrides: Partial<CommandCenterStep> = {}): CommandCenterStep {
  return makeStep({ status: "queued", session_id: null, attempt: 0, started_at: null, ...overrides });
}

/** 让一段 <details> 展开（jsdom 对 summary 点击的实现不稳定：先点，没开就手动开）。 */
function openDetails(details: HTMLDetailsElement) {
  if (!details.open) {
    const summary = details.querySelector("summary");
    if (summary) fireEvent.click(summary);
    if (!details.open) details.open = true;
  }
}

describe("R1 方案确认门", () => {
  beforeEach(() => {
    chatState.agents = [];
  });

  it("待确认方案：显示「分派方案」、共几步、只读的步骤卡片、「开始执行」「取消任务」、没有「以后不再确认」的勾选；没有重新分派，也没有步骤动作", async () => {
    const task = makeTask({ status: "confirming", total_steps: 2, running_steps: 0 });
    const plan = detailOf(task, [
      queuedStep({ id: "task-1-s1", position: 1, title: "写验证码组件" }),
      queuedStep({ id: "task-1-s2", position: 2, title: "接入登录页", depends_on: ["task-1-s1"] }),
    ]);
    await openSelected(task, plan);

    const panel = screen.getByRole("region", { name: "分派方案" });
    expect(within(panel).getByText("分派方案")).toBeInTheDocument();
    expect(within(panel).getByText("共 2 步，确认后才会开始执行")).toBeInTheDocument();
    // 步骤卡片都在方案里（都还没开始）。
    expect(within(panel).getByText("步骤 1 · 写验证码组件")).toBeInTheDocument();
    expect(within(panel).getByText("步骤 2 · 接入登录页")).toBeInTheDocument();
    expect(within(panel).getAllByText("排队中")).toHaveLength(2);
    expect(within(panel).getByRole("button", { name: "开始执行" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "取消任务" })).toBeInTheDocument();
    // 步骤上没有任何动作：还没开始跑。
    for (const name of ["打断", "推进", "重试", "跳过", "进入会话", "查看会话"]) {
      expect(within(panel).queryByRole("button", { name }), name).toBeNull();
    }
    // 表头上没有重新分派（确认时不给）。
    expect(screen.queryByRole("button", { name: "重新分派" })).toBeNull();
    // 中栏不再重复一遍步骤列表。
    expect(document.querySelectorAll('li[data-step-id="task-1-s1"]')).toHaveLength(1);
    // 确认页上没有「以后不再确认」的勾选（按任务记，v0.10.0 公司实测反馈轮第 1 条）。
    expect(within(panel).queryByRole("checkbox")).toBeNull();
    expect(argsOf(invokeMock, "command_center_start_task")).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("状态徽标写「待确认方案」", async () => {
    const task = makeTask({ status: "confirming" });
    await openSelected(task, detailOf(task, [queuedStep()]));
    expect(screen.getAllByText("待确认方案").length).toBeGreaterThan(0);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("点「开始执行」→ command_center_start_task；之后详情回到平时的视图", async () => {
    const task = makeTask({ status: "confirming" });
    await openSelected(task, detailOf(task, [queuedStep()]));

    fireEvent.click(screen.getByRole("button", { name: "开始执行" }));
    expect(argsOf(invokeMock, "command_center_start_task")).toEqual([{ taskId: "task-1" }]);
    // 任务开始执行：方案块消失，平时的操作回来。
    await waitFor(() => expect(screen.queryByRole("region", { name: "分派方案" })).toBeNull());
    expect(screen.getByRole("button", { name: "重新分派" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开始执行" })).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("确认页上没有「以后建任务不再确认」的勾选（按任务记，v0.10.0 公司实测反馈轮第 1 条）", async () => {
    const task = makeTask({ status: "confirming" });
    await openSelected(task, detailOf(task, [queuedStep()]));
    expect(screen.getByRole("region", { name: "分派方案" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText("以后建任务不再确认，直接开始执行")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("确认期间取消任务仍是两段式", async () => {
    const task = makeTask({ status: "confirming" });
    await openSelected(task, detailOf(task, [queuedStep()]));
    const panel = screen.getByRole("region", { name: "分派方案" });

    fireEvent.click(within(panel).getByRole("button", { name: "取消任务" }));
    expect(argsOf(invokeMock, "command_center_cancel_task")).toEqual([]);
    fireEvent.click(within(panel).getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_cancel_task")).toEqual([{ taskId: "task-1" }]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("开始执行被拒：前缀 TASK_NOT_CONFIRMABLE: 不给人看，只显示后面的话", async () => {
    const task = makeTask({ status: "confirming" });
    await openSelected(task, detailOf(task, [queuedStep()]), {
      fail: { command_center_start_task: "TASK_NOT_CONFIRMABLE:这个任务不在待确认状态" },
    });
    fireEvent.click(screen.getByRole("button", { name: "开始执行" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("这个任务不在待确认状态");
    expect(alert).not.toHaveTextContent("TASK_NOT_CONFIRMABLE");
    expect(document.body.textContent).not.toContain("TASK_NOT_CONFIRMABLE");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("确认模式下重新分派：任务回到待确认方案，按钮同样是「开始执行」", async () => {
    const task = makeTask({ status: "active" });
    const detail = detailOf(task, [makeStep()]);
    await openSelected(task, detail);
    // 让替身在重新分派之后把任务改成待确认方案。
    const impl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_replan_task") {
        detail.task.status = "confirming";
        detail.steps = [queuedStep()];
      }
      return impl(cmd, args);
    });

    fireEvent.click(screen.getByRole("button", { name: "重新分派" }));
    fireEvent.change(screen.getByRole("textbox", { name: "调整要求" }), { target: { value: "先只做登录页" } });
    fireEvent.click(screen.getByRole("button", { name: "按这句话重新分派" }));
    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([
      { taskId: "task-1", instruction: "先只做登录页" },
    ]);

    const panel = await screen.findByRole("region", { name: "分派方案" });
    expect(within(panel).getByRole("button", { name: "开始执行" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新分派" })).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("R5 全托管分两类", () => {
  const highRisk = (): RequestRecord =>
    makeRequest({
      kind: "approval",
      tier: "full_auto",
      state: "escalated",
      risk: "high",
      escalated_reason: "high_risk",
      dispatcher_summary: null,
      dispatcher_suggestion: null,
      dispatcher_reason: null,
      payload: { tool: "rm", summary: "删除 dist 目录", approval_kind: "shell" },
    });
  const withAttention = (request: RequestRecord): TaskDetail =>
    detailOf(
      makeTask({ status: "attention", attention_steps: 1 }),
      [makeStep({ attention: "manual_review" })],
      { open_requests: [request] },
    );

  async function openPanel(request: RequestRecord) {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "attention", attention_steps: 1 })],
      details: { "task-1": withAttention(request) },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    const panel = await screen.findByRole("complementary", { name: "需要你处理" });
    return { panel, card: within(panel).getByText(/需要你确认|执行者询问/).closest("li") as HTMLElement };
  }

  it("高风险操作卡：标题、说明、执行者的原话（工具 + 说明）、同意 / 不同意；没有建议、选项、自由填写", async () => {
    const { panel, card } = await openPanel(highRisk());

    expect(within(card).getByText("高风险操作，需要你确认")).toBeInTheDocument();
    expect(within(card).getByText("全托管下这类操作不会自动放行")).toBeInTheDocument();
    expect(within(card).getByText("rm：删除 dist 目录")).toBeInTheDocument();
    expect(within(panel).queryByText("执行者询问")).toBeNull();
    expect(within(card).queryByRole("textbox")).toBeNull();
    expect(within(card).queryByText(/^分派者建议：/)).toBeNull();
    expect(within(card).queryByText("查看执行者原话")).toBeNull();
    // 同意 → approve。
    fireEvent.click(within(card).getByRole("button", { name: "同意" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "approve" } },
      ]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("高风险操作卡：不同意 → deny", async () => {
    const { card } = await openPanel(highRisk());
    fireEvent.click(within(card).getByRole("button", { name: "不同意" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "deny" } },
      ]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("人工审核下遇到高风险操作：照常经分派者转述，卡上标出「高风险」", async () => {
    const { card } = await openPanel(
      makeRequest({
        kind: "approval",
        tier: "manual_review",
        risk: "high",
        escalated_reason: null,
        dispatcher_summary: "执行者想删除 dist 目录，是否允许？",
        payload: { tool: "rm", summary: "删除 dist 目录" },
      }),
    );
    expect(within(card).getByText("执行者询问")).toBeInTheDocument();
    expect(within(card).getByText("高风险")).toBeInTheDocument();
    expect(within(card).getByText("执行者想删除 dist 目录，是否允许？")).toBeInTheDocument();
    expect(within(card).queryByText("高风险操作，需要你确认")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("R2 人工审核卡", () => {
  const QUESTION = "要不要顺带把日志也换成新接口";

  function escalated(overrides: Partial<RequestRecord> = {}): RequestRecord {
    return makeRequest({
      state: "escalated",
      tier: "manual_review",
      dispatcher_summary: `执行者问：${QUESTION}？`,
      dispatcher_suggestion: "approve",
      dispatcher_reason: "依赖版本已锁定，改动范围小",
      payload: {
        prompt: QUESTION,
        options: [
          { id: "yes", label: "顺带改日志", description: "日志另开一个任务" },
          { id: "no", label: "只改登录页" },
        ],
        allow_multiple: false,
        allow_custom_text: true,
      },
      ...overrides,
    });
  }

  async function openCard(request: RequestRecord) {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "attention", attention_steps: 1 })],
      details: {
        "task-1": detailOf(makeTask({ status: "attention", attention_steps: 1 }), [makeStep({ attention: "manual_review" })], {
          open_requests: [request],
        }),
      },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    const panel = await screen.findByRole("complementary", { name: "需要你处理" });
    return { panel, card: within(panel).getByText("执行者询问").closest("li") as HTMLElement };
  }

  it("建议后面跟着理由；正文仍是分派者的转述", async () => {
    const { card } = await openCard(escalated());
    expect(within(card).getByText(`执行者问：${QUESTION}？`)).toBeInTheDocument();
    const line = card.querySelector("[data-suggestion-line]") as HTMLElement;
    expect(line.textContent).toContain("分派者建议：同意");
    expect(line.textContent).toContain("——依赖版本已锁定，改动范围小");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("没有理由时建议行只有建议", async () => {
    const { card } = await openCard(escalated({ dispatcher_reason: null }));
    const line = card.querySelector("[data-suggestion-line]") as HTMLElement;
    expect(line.textContent).toBe("分派者建议：同意");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("「查看执行者原话」展开后显示执行者的问题与选项；答复流程不变", async () => {
    const { card } = await openCard(escalated());
    const details = card.querySelector("details") as HTMLDetailsElement;
    expect(within(details).getByText("查看执行者原话")).toBeInTheDocument();
    expect(details.open).toBe(false);

    openDetails(details);
    expect(details.open).toBe(true);
    expect(within(details).getByText(QUESTION)).toBeInTheDocument();
    expect(within(details).getByText(/顺带改日志/)).toBeInTheDocument();
    expect(within(details).getByText(/只改登录页/)).toBeInTheDocument();
    // 原话里的选项文字与上面的选项按钮各算各的：选项按钮仍在，答复照旧。
    fireEvent.click(within(card).getByRole("button", { name: /^顺带改日志/ }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "option", value: "yes" } },
      ]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("审批类请求的原话：工具 + 说明", async () => {
    const { card } = await openCard(
      escalated({
        kind: "approval",
        dispatcher_suggestion: null,
        payload: { tool: "rm", summary: "删除 dist 目录" },
      }),
    );
    const details = card.querySelector("details") as HTMLDetailsElement;
    openDetails(details);
    expect(within(details).getByText("rm：删除 dist 目录")).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("R3 疑似卡住卡", () => {
  async function openStuck(step: Partial<CommandCenterStep>) {
    const onOpenSession = vi.fn();
    const stuck = makeStep({
      id: "task-1-s2",
      position: 2,
      status: "running",
      attention: "stuck",
      suspected_stuck: true,
      last_progress_at: Date.now() - 12 * MINUTE,
      ...step,
    });
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "attention", attention_steps: 1 })],
      details: {
        "task-1": detailOf(
          makeTask({ status: "attention", attention_steps: 1 }),
          [makeStep({ id: "task-1-s1", attention: "none" }), stuck],
        ),
      },
    });
    render(
      <CommandCenterPage onBack={vi.fn()} onOpenSession={onOpenSession} focusTask={{ taskId: "task-1", key: 1 }} />,
    );
    const panel = await screen.findByRole("complementary", { name: "需要你处理" });
    const card = panel.querySelector('li[data-attention-kind="stuck"]') as HTMLElement;
    return { card, onOpenSession };
  }

  it("卡上有最近进展（相对时间 + 文字）、「查看会话」、打断、推进", async () => {
    const { card, onOpenSession } = await openStuck({
      recent_progress: [
        makeProgress({ at: Date.now() - 5 * MINUTE - 2_000, kind: "tool_start", text: "运行测试" }),
        makeProgress({ at: Date.now() - 3 * MINUTE - 2_000, kind: "text", text: "测试还差两个用例" }),
      ],
    });
    expect(within(card).getByText("最近进展")).toBeInTheDocument();
    expect(within(card).getByText("5 分钟前")).toBeInTheDocument();
    expect(within(card).getByText("运行测试")).toBeInTheDocument();
    expect(within(card).getByText("3 分钟前")).toBeInTheDocument();
    expect(within(card).getByText("测试还差两个用例")).toBeInTheDocument();

    const view = within(card).getByRole("button", { name: "查看会话" });
    fireEvent.click(view);
    expect(onOpenSession).toHaveBeenCalledWith("D:\\work\\jishu-hub", "sess-1", "jishu-self");
    expect(within(card).getByRole("button", { name: "打断" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "推进" })).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("还没有可显示的进展时说明一句；「查看会话」与「打断」「推进」照旧", async () => {
    const { card } = await openStuck({ recent_progress: [] });
    expect(within(card).getByText("最近进展")).toBeInTheDocument();
    expect(within(card).getByText("还没有可显示的进展")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "查看会话" })).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("受阻 / 失败的卡不显示「查看会话」（只有疑似卡住的卡给）", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "attention", attention_steps: 1 })],
      details: {
        "task-1": detailOf(makeTask({ status: "attention", attention_steps: 1 }), [
          makeStep({ id: "s-blk", status: "blocked", attention: "blocked", error: "需要你决定用哪个库" }),
        ]),
      },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    const panel = await screen.findByRole("complementary", { name: "需要你处理" });
    expect(within(panel).queryByRole("button", { name: "查看会话" })).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("R4 列表分组与删除任务", () => {
  beforeEach(() => {
    chatState.agents = [];
  });

  it("按「需要你处理 → 进行中 → 已结束」分组，组内新的在前，空组不出现", async () => {
    const T = 1_764_400_000_000;
    const items = [
      makeTask({ id: "old-active", title: "旧进行中", status: "active", created_at: T + 1 }),
      makeTask({ id: "cancelled", title: "取消的", status: "cancelled", created_at: T + 9 }),
      makeTask({ id: "new-active", title: "新进行中", status: "active", created_at: T + 5 }),
      makeTask({ id: "att", title: "有事要做", status: "attention", created_at: T + 2 }),
      makeTask({ id: "confirm", title: "待确认", status: "confirming", created_at: T + 7 }),
      makeTask({ id: "dispatch", title: "分派中", status: "dispatching", created_at: T + 6 }),
      makeTask({ id: "pending", title: "待分派", status: "pending", created_at: T + 8 }),
      makeTask({ id: "done", title: "做完的", status: "done", created_at: T + 4 }),
    ];
    installBackend(invokeMock, { tasks: items, details: {} });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    const nav = await screen.findByRole("navigation", { name: "任务列表" });
    // 等列表渲染出来（分组标题条出现）再数。标题条是可折叠的按钮（与会话列表的「常规会话」同款）。
    await waitFor(() => expect(nav.querySelector('button[data-sidebar-group="attention"]')).not.toBeNull());
    expect([...nav.querySelectorAll("button[data-sidebar-group]")].map((h) => h.textContent)).toEqual([
      "需要你处理(1)",
      "进行中(5)",
      "已结束(2)",
    ]);
    const groups = [...nav.querySelectorAll("section[data-task-group]")];
    expect(groups.map((g) => g.getAttribute("data-task-group"))).toEqual(["attention", "running", "ended"]);
    const titles = (g: Element) => [...g.querySelectorAll("button[data-task-id]")].map((b) => b.getAttribute("data-task-id"));
    expect(titles(groups[0])).toEqual(["att"]);
    expect(titles(groups[1])).toEqual(["pending", "confirm", "dispatch", "new-active", "old-active"]);
    expect(titles(groups[2])).toEqual(["cancelled", "done"]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("只有已结束的任务时，另外两组不出现", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ id: "done", status: "done" }), makeTask({ id: "gone", status: "cancelled", created_at: 2 })],
      details: {},
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    const nav = await screen.findByRole("navigation", { name: "任务列表" });
    await waitFor(() => expect(nav.querySelector('button[data-sidebar-group="ended"]')).not.toBeNull());
    expect([...nav.querySelectorAll("button[data-sidebar-group]")].map((h) => h.textContent)).toEqual(["已结束(2)"]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("删除任务是两段式，只对已结束的任务；删掉后改选相邻的任务，且不再读它", async () => {
    const done = makeTask({ id: "task-1", title: "做完的", status: "done" });
    const other = makeTask({ id: "task-2", title: "取消的", status: "cancelled", created_at: 1 });
    installBackend(invokeMock, {
      tasks: [done, other],
      details: {
        "task-1": detailOf(done, [makeStep({ status: "completed" })]),
        "task-2": detailOf(other, [makeStep({ status: "cancelled", session_id: null })]),
      },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    await screen.findByText("执行智能体");
    const readsBefore = argsOf(invokeMock, "command_center_get_task").length;

    fireEvent.click(screen.getByRole("button", { name: "删除任务" }));
    expect(argsOf(invokeMock, "command_center_delete_task")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_delete_task")).toEqual([{ taskId: "task-1" }]);

    // 列表里没有了；改选了相邻的那个任务；被删的任务没有被再读一次。
    // 详情页不再写任务标题（标题栏的任务条里有）：看详情落在了哪个任务上（删完换了任务；装包后第九轮反馈起
    // 选任务不动页签，所以还停在看板上）。
    await waitFor(() =>
      expect(document.querySelector('[data-task-view="board"][data-task-id="task-2"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-task-id="task-3"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "做完的" })).toBeNull();
    const laterReads = argsOf(invokeMock, "command_center_get_task").slice(readsBefore);
    expect(laterReads.some((args) => args?.taskId === "task-1")).toBe(false);
    expect(laterReads).toContainEqual({ taskId: "task-2" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("删除最后一个任务：右栏换成新建任务表单（没有任务可选 = 正在新建）", async () => {
    const done = makeTask({ id: "task-1", title: "做完的", status: "done" });
    installBackend(invokeMock, { tasks: [done], details: { "task-1": detailOf(done, []) } });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    await screen.findByText("执行智能体");
    fireEvent.click(screen.getByRole("button", { name: "删除任务" }));
    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    // 没有任务了：在看板上删的、页签不动，右栏就是新建任务表单；左栏列表写「暂无任务」；被删任务的详情不再显示。
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(document.querySelector('[data-task-id="task-1"]')).toBeNull();
    expect(screen.getByText("暂无任务")).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("删除被拒（TASK_NOT_FINISHED:）：只显示后面的人话", async () => {
    const done = makeTask({ id: "task-1", title: "做完的", status: "done" });
    installBackend(invokeMock, {
      tasks: [done],
      details: { "task-1": detailOf(done, []) },
      fail: { command_center_delete_task: "TASK_NOT_FINISHED:任务还没结束（现在是「进行中」），结束后才能删除" },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await showBoard("task-1");
    await screen.findByText("执行智能体");
    fireEvent.click(screen.getByRole("button", { name: "删除任务" }));
    fireEvent.click(screen.getByRole("button", { name: CONFIRM }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("任务还没结束（现在是「进行中」），结束后才能删除");
    expect(alert).not.toHaveTextContent("TASK_NOT_FINISHED");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("S7 已结束的任务只能删除", () => {
  beforeEach(() => {
    chatState.agents = [];
  });

  it.each([
    ["done", "已完成"],
    ["cancelled", "已取消"],
  ])("状态 %s：没有重新分派和取消任务，只有删除任务", async (status) => {
    const task = makeTask({ status: status as TaskListItem["status"] });
    await openSelected(task, detailOf(task, [makeStep({ status: status === "done" ? "completed" : "cancelled", session_id: null })]));

    expect(screen.queryByRole("button", { name: "重新分派" })).toBeNull();
    expect(screen.queryByRole("button", { name: "取消任务" })).toBeNull();
    expect(screen.getByRole("button", { name: "删除任务" })).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_cancel_task")).toEqual([]);
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it.each([
    ["pending"],
    ["dispatching"],
    ["active"],
    ["attention"],
  ] as const)("进行中的任务（%s）：有重新分派和取消任务，没有删除", async (status) => {
    const task = makeTask({ status });
    await openSelected(task, detailOf(task, []));
    expect(screen.getByRole("button", { name: "重新分派" })).toBeInTheDocument();
    // 「需要你处理」而还没有方案的任务，右侧栏的「没有拿到方案」卡上也有一个「取消任务」（v0.10.1 需求4 L3 / L4）：
    // 这里核对的是任务头上那一排，所以只在那一排里找。
    const headerActions = document.querySelector('[data-task-actions="running"]') as HTMLElement | null;
    expect(headerActions).not.toBeNull();
    expect(within(headerActions!).getByRole("button", { name: "取消任务" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "删除任务" })).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("R4-bis 任务行的项目一行", () => {
  const projects = [
    { path: "D:\\work\\alpha", name: "alpha", display_name: "alpha" },
    { path: "D:\\work\\beta", name: "beta", display_name: "beta（work）" },
    { path: "D:\\work\\gamma", name: "gamma", display_name: "gamma" },
  ];

  it("「涉及：A、B」；超过两个写「涉及：A 等 N 个项目」；没有项目时这一行不出现", async () => {
    const T = 1_764_400_000_000;
    installBackend(invokeMock, {
      projects,
      details: {},
      tasks: [
        makeTask({ id: "two", title: "两个项目", status: "active", created_at: T + 3, project_paths: ["D:\\work\\alpha", "D:\\work\\beta"] }),
        makeTask({ id: "many", title: "很多项目", status: "active", created_at: T + 2, project_paths: ["D:\\work\\alpha", "D:\\work\\beta", "D:\\work\\gamma"] }),
        makeTask({ id: "none", title: "还没有方案", status: "pending", created_at: T + 1, project_paths: [] }),
      ],
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    const nav = await screen.findByRole("navigation", { name: "任务列表" });
    const row = (id: string) => nav.querySelector(`[data-task-id="${id}"]`) as HTMLElement;
    await waitFor(() => expect(row("two").querySelector("[data-task-involves]")).not.toBeNull());

    expect(row("two").querySelector("[data-task-involves]")?.textContent).toBe("涉及：alpha、beta（work）");
    expect(row("many").querySelector("[data-task-involves]")?.textContent).toBe("涉及：alpha 等 3 个项目");
    expect(row("none").querySelector("[data-task-involves]")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("标题和第二行被截断时，悬浮提示给全称；行上显示的字不变（v0.10.1 需求1 A2-3）", async () => {
    const T = 1_764_400_000_000;
    const longTitle = "把登录页的表单校验补上，并且把注册页的也一起改成同一套规则，别漏掉忘记密码那一页";
    installBackend(invokeMock, {
      projects,
      details: {},
      tasks: [
        makeTask({
          id: "long",
          title: longTitle,
          goal: "三个页面的表单校验用同一套规则",
          status: "active",
          created_at: T + 3,
          batch_count: 2,
          completed_steps: 1,
          total_steps: 3,
          project_paths: ["D:\\work\\alpha", "D:\\work\\beta"],
        }),
      ],
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    const nav = await screen.findByRole("navigation", { name: "任务列表" });
    // 先等这一行画出来，再找行里的东西（机器忙的时候行比导航条晚到）
    await waitFor(() => expect(nav.querySelector('[data-task-id="long"]')).not.toBeNull(), { timeout: 4000 });
    const row = nav.querySelector('[data-task-id="long"]') as HTMLElement;
    await waitFor(() => expect(row.querySelector("[data-task-involves]")).not.toBeNull(), { timeout: 4000 });

    // 标题：完整的标题在前、要做成什么在后
    const title = row.querySelector("span.truncate") as HTMLElement;
    expect(title).toHaveTextContent(longTitle);
    expect(title.getAttribute("title")).toBe(`${longTitle}\n三个页面的表单校验用同一套规则`);
    // 第二行：悬浮提示就是这一行的全文
    const second = row.querySelector("[data-task-involves]")!.closest("p") as HTMLElement;
    expect(second.textContent).toBe("进行中 · 2 个批次 · 涉及：alpha、beta（work）");
    expect(second.getAttribute("title")).toBe("进行中 · 2 个批次 · 涉及：alpha、beta（work）");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("S2 步骤卡片上的「查看指令」", () => {
  beforeEach(() => {
    chatState.agents = [];
  });

  it("可展开看完整指令；标题的悬停提示保留", async () => {
    const task = makeTask();
    await openSelected(task, detailOf(task, [makeStep({ instruction: "实现验证码组件\n并接入登录页" })]));
    const card = document.querySelector('li[data-step-id="task-1-s1"]') as HTMLElement;
    const details = card.querySelector("details") as HTMLDetailsElement;
    expect(within(details).getByText("查看指令")).toBeInTheDocument();
    openDetails(details);
    expect(within(details).getByText(/实现验证码组件\s+并接入登录页/)).toBeInTheDocument();
    expect(card.querySelector("h4")).toHaveAttribute("title", "实现验证码组件\n并接入登录页");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("S3 新建任务空目标提交只出一个告警", () => {
  beforeEach(() => {
    chatState.agents = [{ id: "jishu-self", display_name: "Jishu Agent" }];
  });

  it("空目标提交：恰好一个 role=alert", async () => {
    installBackend(invokeMock, { tasks: [] });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    const start = screen.getByRole("button", { name: "开始任务" });
    await waitFor(() => expect(start).not.toBeDisabled());
    fireEvent.click(start);

    expect(await screen.findByText("请填写要做成什么")).toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("候选清单还没到就提交空目标：仍然只有一个告警（不会同时冒出「没有可用的智能体」）；候选到了才开始任务才可点", async () => {
    let releaseAgents: ((value: unknown) => void) | null = null;
    installBackend(invokeMock, { tasks: [] });
    const impl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "command_center_agents" ? new Promise((resolve) => { releaseAgents = resolve; }) : impl(cmd, args),
    );
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    const goal = await screen.findByRole("textbox", { name: "要做成什么" });

    // 候选清单没到：开始任务不可点（那时还判不了有没有可用的智能体）。
    expect(screen.getByRole("button", { name: "开始任务" })).toBeDisabled();
    // 用回车提交（绕过按钮）：空目标仍只出目标这一个告警。
    fireEvent.submit(goal.closest("form") as HTMLFormElement);
    expect(await screen.findByText("请填写要做成什么")).toBeInTheDocument();
    expect(screen.queryByText("没有可用的智能体，无法开始任务")).toBeNull();
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    // 候选到了（一个可用的都没有）：按钮恢复可点；填了目标再提交才提示没有可用的智能体。
    await act(async () => {
      releaseAgents?.([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const start = screen.getByRole("button", { name: "开始任务" });
    await waitFor(() => expect(start).not.toBeDisabled());
    fireEvent.change(goal, { target: { value: "做点事" } });
    fireEvent.click(start);
    expect(await screen.findByText("没有可用的智能体，无法开始任务")).toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("S6 不可用的智能体", () => {
  beforeEach(() => {
    chatState.agents = [{ id: "jishu-self", display_name: "Jishu Agent" }];
    window.localStorage.clear();
  });

  const agents = [
    { id: "jishu-self", builtin: true, label: "Jishu-self", usable: true, unusable_reason: null },
    { id: "cli-only", builtin: false, label: "命令行专用", usable: false, unusable_reason: "cli_transport" as const },
    { id: "missing", builtin: false, label: "没装的", usable: false, unusable_reason: "not_installed" as const },
  ];

  // 候选清单是异步到的：等两组的智能体都选定（默认选可用的）再点开看。
  const waitAgents = async () => {
    await waitFor(() => {
      expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
      expect(pickerValue("executor", "agent")).toBe("jishu-self");
    });
  };

  it("两组选择器都列出全部智能体：不可用的是禁用项、原因写在选项里，不再另起说明行；默认选可用的", async () => {
    installBackend(invokeMock, { tasks: [], agents });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await waitAgents();

    for (const role of ["dispatcher", "executor"] as const) {
      const options = openPicker(role, "agent");
      expect(options).toHaveLength(3);
      const cli = options.find((option) => option.dataset.option === "cli-only");
      const missing = options.find((option) => option.dataset.option === "missing");
      expect(cli).toHaveTextContent("命令行专用（仅支持命令行）");
      expect(missing).toHaveTextContent("没装的（未安装）");
      expect(cli).toBeDisabled();
      expect(missing).toBeDisabled();
      const usable = options.find((option) => option.dataset.option === "jishu-self");
      expect(usable).toHaveTextContent("Jishu Agent");
      expect(usable).not.toBeDisabled();
      expect(usable).toHaveAttribute("aria-selected", "true");
      closePickers();
    }
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
    expect(pickerValue("executor", "agent")).toBe("jishu-self");
    // 原因只写在选项里（v0.10.0 公司实测反馈轮第 2 条）：表单里没有单独的说明行。
    expect(screen.queryByText("命令行专用：只支持命令行方式，暂不能在指挥台里使用")).toBeNull();
    expect(screen.queryByText("没装的：尚未安装")).toBeNull();
    expect(screen.queryByText("命令行专用（暂不可用）")).toBeNull();
    expect(screen.queryByText("没装的（暂不可用）")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("一个可用的都没有：选择器里只有禁用项，提交被拦", async () => {
    installBackend(invokeMock, { tasks: [], agents: agents.filter((agent) => !agent.usable) });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await waitFor(() => expect(pickerTrigger("dispatcher", "agent")).not.toBeDisabled());
    // 点开只有两项，都是禁用的（没有可选的）。
    const options = openPicker("dispatcher", "agent");
    expect(options).toHaveLength(2);
    expect(options.every((option) => option.hasAttribute("disabled"))).toBe(true);
    closePickers();
    fireEvent.change(screen.getByRole("textbox", { name: "要做成什么" }), { target: { value: "做点事" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    expect(await screen.findByText("没有可用的智能体，无法开始任务")).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("S8 项目的显示名", () => {
  beforeEach(() => {
    chatState.agents = [{ id: "jishu-self", display_name: "Jishu Agent" }];
  });

  const projects = [
    { path: "D:\\work\\test", name: "test", display_name: "test（work）" },
    { path: "D:\\demo\\test", name: "test", display_name: "test（demo）" },
  ];

  it("新建表单的项目范围用显示名区分同名项目，完整路径在 title 里", async () => {
    installBackend(invokeMock, { tasks: [], projects });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    const one = await screen.findByRole("button", { name: "test（work）" });
    const two = screen.getByRole("button", { name: "test（demo）" });
    expect(one).toHaveAttribute("title", "D:\\work\\test");
    expect(two).toHaveAttribute("title", "D:\\demo\\test");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("任务详情的项目范围、步骤卡片、处理面板都写显示名", async () => {
    const task = makeTask({ status: "attention", attention_steps: 1, project_scope: ["D:\\work\\test"] });
    await openSelected(task, detailOf(task, [makeStep({ project_path: "D:\\demo\\test", attention: "stuck", suspected_stuck: true })], { open_requests: [] }), { projects });
    // 项目范围。
    expect(screen.getByText("test（work）")).toHaveAttribute("title", "D:\\work\\test");
    // 步骤卡片。
    expect(screen.getByText("项目：test（demo）")).toHaveAttribute("title", "D:\\demo\\test");
    // 处理面板里的卡。
    const panel = screen.getByRole("complementary", { name: "需要你处理" });
    expect(within(panel).getByText(/test（demo）/)).toBeInTheDocument();
    expect(within(panel).queryByText(/· test$/)).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("清单里没有的项目退回路径最后一段", async () => {
    const task = makeTask();
    await openSelected(task, detailOf(task, [makeStep({ project_path: "D:\\elsewhere\\jishu-hub" })]));
    expect(screen.getByText("项目：jishu-hub")).toHaveAttribute("title", "D:\\elsewhere\\jishu-hub");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});


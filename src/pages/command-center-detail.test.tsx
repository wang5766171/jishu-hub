/**
 * 任务详情（v0.10.0 需求2）：审批档切换、步骤动作（打断 / 推进 / 重试 / 跳过）、
 * 两段式取消、重新分派、进入会话、分派者对话、动态。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { makeBatch, makeDetail, makeStep, makeTask, makeTurn } from "@/features/command-center/__fixtures__/test-data";
import type { CommandCenterStep, StepStatus, TalkReply, TaskDetail } from "@/features/command-center/types";
import { resetCenterViewForTests, setViewMode } from "@/features/command-center/command-center-view";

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

  it("已打断 / 受阻 / 失败的步骤：推进 + 重试 + 跳过（两段式），没有打断", async () => {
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

  it("已取消的任务：没有重新分派 / 取消任务，审批档不可改", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "cancelled" })],
      details: { "task-1": detailWith([makeStep({ status: "cancelled", session_id: null })], { status: "cancelled" }) },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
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
    expect(await screen.findByText("分派者正在拆分步骤，方案出来后会立即执行。")).toBeInTheDocument();
  });
});

describe("任务详情：分派者对话与动态", () => {
  beforeEach(() => {
    resetCenterViewForTests();
    installBackend(invokeMock);
  });
  afterEach(() => resetCenterViewForTests());

  it("看板模式不读对话；切到会话模式才读：它自己做的事是小卡片（按种类标出、复核带步骤号），没完成的标出来；切回看板就收起", async () => {
    await openDetail([makeStep()], {
      transcripts: {
        "task-1": [
          makeTurn({ kind: "dispatch", prompt: "请把目标拆分步骤", output: "{\"steps\":[]}" }),
          makeTurn({ at: makeTurn().at + 60_000, kind: "review", step_id: "task-1-s1", prompt: "这一步做完了吗", output: null, ok: false }),
        ],
      },
    });
    expect(argsOf(invokeMock, "command_center_dispatcher_transcript")).toEqual([]);
    expect(screen.queryByText("拆分步骤")).toBeNull();
    expect(document.querySelector('[data-task-view="board"]')).not.toBeNull();

    act(() => setViewMode("chat"));
    expect(await screen.findByText("拆分步骤")).toBeInTheDocument();
    expect(screen.getByText("复核步骤 1")).toBeInTheDocument();
    expect(screen.getByText("这一轮没有完成")).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_dispatcher_transcript")).toEqual([{ taskId: "task-1" }]);
    expect(document.querySelector('[data-task-view="chat"]')).not.toBeNull();
    // 小卡片点开能看这一轮的输入。
    fireEvent.click(screen.getByText("拆分步骤"));
    expect(screen.getByText("请把目标拆分步骤")).toBeInTheDocument();

    act(() => setViewMode("board"));
    await waitFor(() => expect(screen.queryByText("拆分步骤")).toBeNull());
  });

  it("会话模式：发一句话 → command_center_talk；等回答时先画你那句 + 正在想；回答回来后对话里多一轮", async () => {
    const turns = [makeTurn({ kind: "dispatch", prompt: "请把目标拆分步骤", output: "{\"steps\":[]}" })];
    let answer!: () => void;
    await openDetail([makeStep()], {
      transcripts: { "task-1": turns },
      talk: (_taskId, message) =>
        new Promise<TalkReply>((resolve) => {
          answer = () => {
            turns.push(makeTurn({ at: makeTurn().at + 120_000, kind: "talk", prompt: message, output: "第 1 步正在进行" }));
            resolve({ reply: "第 1 步正在进行", done: null });
          };
        }),
    });
    act(() => setViewMode("chat"));
    const input = await screen.findByRole("textbox", { name: /和主智能体说点什么/ });
    fireEvent.change(input, { target: { value: "现在进行到哪一步了？" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(argsOf(invokeMock, "command_center_talk")).toEqual([{ taskId: "task-1", message: "现在进行到哪一步了？" }]);
    expect(await screen.findByText("现在进行到哪一步了？")).toBeInTheDocument();
    expect(screen.getByText(/主智能体正在想/)).toBeInTheDocument();
    expect(document.querySelector("[data-talk-pending]")).not.toBeNull();

    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await screen.findByText("第 1 步正在进行")).toBeInTheDocument();
    expect(screen.queryByText(/主智能体正在想/)).toBeNull();
    expect(document.querySelector("[data-talk-pending]")).toBeNull();
    expect(screen.getAllByText("现在进行到哪一步了？")).toHaveLength(1);
    expect(argsOf(invokeMock, "command_center_dispatcher_transcript").length).toBeGreaterThanOrEqual(2);
  });

  it("会话模式：分派者没能回答 → 页面内提示后端的那句话，输入框还能用", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask()],
      details: { "task-1": makeDetail() },
      transcripts: { "task-1": [] },
      talk: () => Promise.reject("分派者没能回答：等待分派者回应超时"),
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    // 等任务进来（进入任务默认落在看板），再切到会话。
    await waitFor(() => expect(document.querySelector('[data-task-view="board"]')).not.toBeNull());
    act(() => setViewMode("chat"));
    const input = await screen.findByRole("textbox", { name: /和主智能体说点什么/ });
    fireEvent.change(input, { target: { value: "在吗" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("分派者没能回答：等待分派者回应超时");
    expect(screen.getByRole("textbox", { name: /和主智能体说点什么/ })).toBeEnabled();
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
    await waitFor(() => expect(document.querySelector('[data-task-view="board"]')).not.toBeNull());
    return view;
  }

  it("看板上步骤区下面就是产物：按批次 → 步骤 → 文件（相对路径、批次带要求、读不到会话的写明）；点文件右边浮出预览、点别的换过去、能关", async () => {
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
    // 没点之前没有预览。
    expect(document.querySelector("[data-artifact-drawer]")).toBeNull();

    fireEvent.click(within(section).getByRole("button", { name: "docs/a.md" }));
    await waitFor(() => expect(argsOf(invokeMock, "read_text_file")).toContainEqual({ path: A }));
    expect(await screen.findByRole("heading", { level: 1, name: "标题" })).toBeInTheDocument();
    fireEvent.click(within(section).getByRole("button", { name: "docs/shot.png" }));
    await waitFor(() => expect(argsOf(invokeMock, "read_image_as_data_url")).toContainEqual({ path: PNG }));
    expect(await screen.findByRole("img")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
    await waitFor(() => expect(document.querySelector("[data-artifact-drawer]")).toBeNull());
  });

  it("打开文件夹：每行与预览栏都发 reveal_in_file_manager；用系统默认应用打开发 open_with_default_app；失败写在页面上", async () => {
    const { container } = await openBoard();
    await waitFor(() => expect(argsOf(invokeMock, "command_center_artifacts")).toHaveLength(1));
    fireEvent.click(container.querySelector('[data-artifact-reveal="D:/work/jishu-hub/docs/shot.png"]') as HTMLElement);
    await waitFor(() => expect(argsOf(invokeMock, "reveal_in_file_manager")).toContainEqual({ path: PNG }));
    fireEvent.click(screen.getByRole("button", { name: "docs/a.md" }));
    await waitFor(() => expect(argsOf(invokeMock, "read_text_file")).toContainEqual({ path: A }));
    const drawer = (await waitFor(() => {
      const el = document.querySelector("[data-artifact-drawer]");
      if (!el) throw new Error("no drawer");
      return el as HTMLElement;
    })) as HTMLElement;
    fireEvent.click(within(drawer).getByRole("button", { name: "打开文件夹" }));
    await waitFor(() => expect(argsOf(invokeMock, "reveal_in_file_manager")).toContainEqual({ path: A }));
    fireEvent.click(within(drawer).getByRole("button", { name: "用系统默认应用打开" }));
    await waitFor(() => expect(argsOf(invokeMock, "open_with_default_app")).toContainEqual({ path: A }));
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
    expect(await screen.findByText("这个任务还没有产出文件。", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(document.querySelector("[data-artifact-file]")).toBeNull();
    const reads = () => argsOf(invokeMock, "command_center_artifacts").length;
    const before = reads();
    const section = document.querySelector("[data-artifacts-section]") as HTMLElement;
    fireEvent.click(within(section).getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("进入任务默认看板：切到会话后换一个任务，回到看板；模式不再记在本机", async () => {
    await openBoard({
      tasks: [makeTask(), makeTask({ id: "task-2", title: "第二个任务" })],
      details: {
        "task-1": twoBatches(),
        "task-2": makeDetail({ task: makeTask({ id: "task-2", title: "第二个任务" }), steps: [makeStep({ id: "task-2-s1", task_id: "task-2", session_id: "sess-9" })] }),
      },
    });
    expect(document.querySelector('[data-task-view="board"]')).not.toBeNull();
    act(() => setViewMode("chat"));
    expect(document.querySelector('[data-task-view="chat"]')).not.toBeNull();
    expect(window.localStorage.getItem("jishu-hub.command-center.view.v1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /第二个任务/ }));
    await waitFor(() => expect(document.querySelector('[data-task-id="task-2"][data-task-view="board"]')).not.toBeNull());
    expect(document.querySelector('[data-task-view="chat"]')).toBeNull();
  });
});

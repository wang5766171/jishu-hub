/**
 * 待办面板的任务步骤面（v0.10.3 需求13 批次05）——纯逻辑与装配。
 *
 * 批次05 反馈的根因之一：任务指挥台的步骤执行者是引擎拉起的常规会话、消息流里没有 subagent 调用，
 * 待办面板认不出它们。这里把「会话属于哪个任务、有哪些带会话号的步骤」交给面板：只列有会话号的、
 * 不管运行中 / 已完成 / 失败都列（都能点开看——用户反馈第 2 点）；选中态按会话作用域；步骤会话正文
 * 经指挥台读、在跑时按节奏重读。
 *
 * invokeCommand 用测试内 mock（command_center_step_session_messages）；MessageView 用替身数条数
 * （待办子代理面同一先例）。
 */
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SidebarPanelProps } from "@/features/session-kernel/plugins/types";
import type { LeadInfo, StepInfo } from "./types";
import {
  clearTodoStepSelection,
  openTodoStepTranscript,
  toTodoSteps,
  TodoStepsSection,
  TodoStepTranscriptSidebar,
  useTodoStepSelection,
  useTodoStepSessionMessages,
} from "./todo-task-steps";

const invokeMock = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/components/sessions/message-view", () => ({
  MessageView: ({ messages }: { messages: unknown[] }) => (
    <div data-testid="message-view-stub">步骤会话正文 {messages.length} 条</div>
  ),
}));

const STEP_MESSAGES = [
  { role: "user", content: [{ type: "text", text: "在项目里做一件小事…" }], timestamp: 1 },
  {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "t1",
        name: "todo",
        input: { action: "create", subject: "读 README" },
      },
      { type: "text", text: "两条待办都完成了" },
    ],
    timestamp: 2,
  },
];

const LEAD_INFO: LeadInfo = {
  task_id: "task-1",
  task_title: "待办演练",
  executor_agent_id: "jishu-self",
  executor_mode: "unified",
  steps: [
    {
      id: "s3",
      position: 3,
      batch_no: 1,
      title: "还没开跑的",
      status: "queued",
      attention: "none",
      project_path: "D:\\p",
      session_id: null,
      agent_id: null,
      suspected_stuck: false,
    },
    {
      id: "s2",
      position: 2,
      batch_no: 1,
      title: "跑完的那步",
      status: "completed",
      attention: "none",
      project_path: "D:\\p",
      session_id: "sess-s2",
      agent_id: "claude",
      suspected_stuck: false,
    },
    {
      id: "s1",
      position: 1,
      batch_no: 1,
      title: "在跑的那步",
      status: "running",
      attention: "none",
      project_path: "D:\\p",
      session_id: "sess-s1",
      agent_id: null,
      suspected_stuck: false,
    },
    {
      id: "s4",
      position: 4,
      batch_no: 1,
      title: "失败的那步",
      status: "failed",
      attention: "failed",
      project_path: "D:\\p",
      session_id: "sess-s4",
      agent_id: null,
      suspected_stuck: false,
    },
  ],
};

function ctxWith(sessionId: string | null) {
  const spy = { openPanel: vi.fn(), closePanel: vi.fn() };
  const ctx = {
    sessionId,
    sessionMeta: { projectPath: "D:\\p", projectEncodedName: "enc" },
    subscribe: {
      messages: (cb: (m: unknown[]) => void) => {
        cb([]);
        return () => {};
      },
    },
    openPanel: spy.openPanel,
    closePanel: spy.closePanel,
  } as unknown as SessionKernelContext;
  return { ctx, spy };
}

async function flushTimers(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  invokeMock.mockReset();
  clearTodoStepSelection();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("toTodoSteps：指挥台结论 → 待办面板的步骤行", () => {
  it("只列有会话号的步骤，按序号排；运行中 / 已完成 / 失败都列（都能点开看）", () => {
    const steps = toTodoSteps(LEAD_INFO);
    expect(steps.map((s) => s.stepId)).toEqual(["s1", "s2", "s4"]);
    expect(steps.map((s) => s.position)).toEqual([1, 2, 4]);
    expect(steps[0]).toMatchObject({ running: true, failed: false, sessionId: "sess-s1", statusLabelKey: "commandCenter.status.step.running" });
    expect(steps[1]).toMatchObject({ running: false, failed: false, agentId: "claude" });
    expect(steps[2]).toMatchObject({ running: false, failed: true, statusLabelKey: "commandCenter.status.step.failed" });
    // 步骤没记执行者 → 任务的默认执行者。
    expect(steps[0]!.agentId).toBe("jishu-self");
    expect(steps.every((s) => s.taskId === "task-1")).toBe(true);
  });

  it("步骤会话（StepInfo）同样列全部带会话号的步骤；普通会话（null）为空表", () => {
    const info: StepInfo = { ...LEAD_INFO, step_id: "s1", step_title: "在跑的那步", step_status: "running" } as StepInfo;
    expect(toTodoSteps(info).map((s) => s.stepId)).toEqual(["s1", "s2", "s4"]);
    expect(toTodoSteps(null)).toEqual([]);
    // 会话号只是空白 → 没有会话，不列。
    expect(toTodoSteps({ ...LEAD_INFO, steps: [{ ...LEAD_INFO.steps[1]!, session_id: "  " }] })).toEqual([]);
  });
});

describe("选中态：按会话作用域、与 openPanel(target) 配对", () => {
  it("点一步：记选中（归属当前会话）+ openPanel 带 target:\"sidebar\"；换会话看不到；清掉就没有", () => {
    const { ctx, spy } = ctxWith("lead-session");
    const step = toTodoSteps(LEAD_INFO)[0]!;
    openTodoStepTranscript(ctx, step, "session.todo-board");
    expect(spy.openPanel).toHaveBeenCalledWith("session.todo-board", { target: "sidebar" });
    const inSession = renderHook(() => useTodoStepSelection("lead-session"));
    expect(inSession.result.current?.stepId).toBe("s1");
    const otherSession = renderHook(() => useTodoStepSelection("another-session"));
    expect(otherSession.result.current).toBeNull();
    act(() => clearTodoStepSelection());
    expect(inSession.result.current).toBeNull();
  });
});

describe("useTodoStepSessionMessages：经指挥台读步骤会话正文", () => {
  it("不在跑：读一次就停（不轮询）", async () => {
    invokeMock.mockResolvedValue(STEP_MESSAGES);
    const step = toTodoSteps(LEAD_INFO)[1]!;
    const { result } = renderHook(() => useTodoStepSessionMessages(step));
    await flushTimers(10);
    expect(invokeMock).toHaveBeenCalledWith("command_center_step_session_messages", { stepId: "s2" });
    expect(result.current.messages).toHaveLength(2);
    await flushTimers(3200);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("在跑：每 1.5s 重读一次；读不到如实报错、不吞", async () => {
    invokeMock.mockResolvedValue(STEP_MESSAGES);
    const step = toTodoSteps(LEAD_INFO)[0]!;
    const { result } = renderHook(() => useTodoStepSessionMessages(step));
    await flushTimers(10);
    expect(result.current.messages).toHaveLength(2);
    await flushTimers(1600);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    invokeMock.mockRejectedValue(new Error("这一步还没有会话"));
    await flushTimers(1600);
    expect(result.current.error).toContain("这一步还没有会话");
  });

  it("step 为 null 不读", () => {
    const { result } = renderHook(() => useTodoStepSessionMessages(null));
    expect(result.current).toEqual({ messages: [], error: null });
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("画法：步骤行 / 步骤节 / 步骤侧栏", () => {
  it("步骤节画「任务步骤」标题与每一步（第 N 步 + 标题 + 状态）；没有步骤不画", () => {
    const steps = toTodoSteps(LEAD_INFO);
    const onOpen = vi.fn();
    const { container } = render(<TodoStepsSection steps={steps} onOpen={onOpen} />);
    expect(container.querySelector('[data-todo-steps-section=""]')).toBeTruthy();
    const rows = [...container.querySelectorAll("[data-todo-step-row]")];
    expect(rows.map((r) => r.getAttribute("data-todo-step-row"))).toEqual(["s1", "s2", "s4"]);
    expect(rows[0]!.textContent).toContain("第 1 步");
    expect(rows[0]!.textContent).toContain("在跑的那步");
    expect(rows[0]!.getAttribute("data-todo-step-status")).toBe("running");
    expect(rows[2]!.getAttribute("data-todo-step-status")).toBe("failed");
    fireEvent.click(rows[1]!);
    expect(onOpen).toHaveBeenCalledWith(steps[1]);
    const empty = render(<TodoStepsSection steps={[]} onOpen={onOpen} />);
    expect(empty.container.querySelector('[data-todo-steps-section=""]')).toBeNull();
  });

  it("步骤侧栏：选中后读正文并用过程视图画出来（MessageView 替身数条数）；「回到待办」清选中 + 只收侧栏", async () => {
    invokeMock.mockResolvedValue(STEP_MESSAGES);
    const card = ctxWith("lead-session");
    const step = toTodoSteps(LEAD_INFO)[1]!;
    openTodoStepTranscript(card.ctx, step, "session.todo-board");
    const side = ctxWith("lead-session");
    const Sidebar = TodoStepTranscriptSidebar as React.ComponentType<SidebarPanelProps>;
    const view = render(<Sidebar ctx={side.ctx} requested />);
    await flushTimers(10);
    expect(view.container.querySelector('[data-subagent-transcript="step:s2"]')).toBeTruthy();
    expect(view.container.textContent).toContain("第 2 步 · 跑完的那步");
    expect(screen.getByTestId("message-view-stub").textContent).toContain("2 条");
    fireEvent.click(view.container.querySelector("[data-subagent-back]")!);
    expect(side.spy.closePanel).toHaveBeenCalledWith({ target: "sidebar" });
    expect(view.container.querySelector("[data-subagent-transcript]")).toBeNull();
  });

  it("步骤侧栏：没有选中（或选中属于别的会话）不画，交给待办插件自己的子代理那一路", () => {
    invokeMock.mockResolvedValue(STEP_MESSAGES);
    const card = ctxWith("lead-session");
    openTodoStepTranscript(card.ctx, toTodoSteps(LEAD_INFO)[0]!, "session.todo-board");
    const other = ctxWith("step-session");
    const Sidebar = TodoStepTranscriptSidebar as React.ComponentType<SidebarPanelProps>;
    const view = render(<Sidebar ctx={other.ctx} requested />);
    expect(view.container.querySelector("[data-subagent-transcript]")).toBeNull();
    expect(view.container.textContent).toBe("");
  });
});

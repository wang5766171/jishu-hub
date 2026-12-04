/**
 * 「需要你处理」面板（v0.10.0 需求2）：等用户答复的执行者询问、疑似卡住、
 * 受阻 / 失败——每件一张卡，答复与动作发对应命令。
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
afterEach(() => resetCenterViewForTests());
import { makeDetail, makeRequest, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import type { RequestRecord, TaskDetail } from "@/features/command-center/types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));


const CONFIRM = "再点一次确认";
const MINUTE = 60_000;

// 用例末尾让点击触发的动作（异步）在 act 作用域里落定，避免状态更新落在 act 之外。
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
type BackendData = NonNullable<Parameters<typeof installBackend>[1]>;

const QUESTION = "要不要顺带把日志也换成新接口";

function escalatedQuestion(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return makeRequest({
    state: "escalated",
    dispatcher_summary: `执行者问：${QUESTION}？`,
    dispatcher_suggestion: "option:yes",
    payload: {
      prompt: QUESTION,
      options: [
        { id: "yes", label: "顺带改日志" },
        { id: "no", label: "只改登录页", description: "日志另开一个任务" },
      ],
      allow_multiple: false,
      allow_custom_text: true,
    },
    ...overrides,
  });
}

function withRequest(request: RequestRecord, steps: TaskDetail["steps"] = [makeStep({ attention: "manual_review" })]) {
  return makeDetail({
    steps,
    open_requests: [request],
    task: makeTask({ status: "attention", attention_steps: 1 }),
  });
}

async function openWithDetail(detail: TaskDetail, extra: BackendData = {}) {
  installBackend(invokeMock, {
    ...extra,
    tasks: [
      makeTask({
        status: detail.task.status,
        attention_steps: detail.steps.filter((step) => step.attention !== "none").length,
      }),
    ],
    details: { "task-1": detail },
  });
  render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
  await showBoard();
  return screen.findByRole("complementary", { name: "需要你处理" });
}

describe("处理面板：执行者询问", () => {
  beforeEach(() => installBackend(invokeMock));

  it("已转述的询问：转述内容、请求种类、分派者的建议、同意 / 不同意 / 选项 / 自由答复都在", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion()));
    const card = within(panel).getByText("执行者询问").closest("li") as HTMLElement;

    expect(within(card).getByText(`执行者问：${QUESTION}？`)).toBeInTheDocument();
    expect(within(card).getByText("提问")).toBeInTheDocument();
    // 评审 R2：建议连成一句「分派者建议：…」。
    expect(within(card).getByText("分派者建议：选择「顺带改日志」")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "同意" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "不同意" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "顺带改日志" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /^只改登录页/ })).toBeInTheDocument();
    expect(within(card).getByRole("textbox", { name: "答复" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "答复" })).toBeInTheDocument();
    // 面板里出现一次；整页零弹窗。
    expect(within(panel).getAllByText("执行者询问")).toHaveLength(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("同意 → answer_request { kind: approve }；答复后收起答复控件", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion()));
    fireEvent.click(within(panel).getByRole("button", { name: "同意" }));

    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "approve" } },
      ]),
    );
    expect(await within(panel).findByText("已答复，正在转达执行者")).toBeInTheDocument();
    await waitFor(() => expect(within(panel).queryByRole("button", { name: "同意" })).toBeNull());
  });

  it("不同意 → answer_request { kind: deny }", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion()));
    fireEvent.click(within(panel).getByRole("button", { name: "不同意" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "deny" } },
      ]),
    );
    await settle();
  });

  it("选某个选项 → answer_request { kind: option, value: 选项 id }", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion()));
    fireEvent.click(within(panel).getByRole("button", { name: /^只改登录页/ }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "option", value: "no" } },
      ]),
    );
    await settle();
  });

  it("自由填写 → answer_request { kind: text, value: 写的话 }（回车与按钮等效）", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion()));
    fireEvent.change(within(panel).getByRole("textbox", { name: "答复" }), { target: { value: "  按 B 方案  " } });
    fireEvent.click(within(panel).getByRole("button", { name: "答复" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "text", value: "按 B 方案" } },
      ]),
    );
    await settle();
  });

  it("空答复不发，页面内提示", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion()));
    fireEvent.click(within(panel).getByRole("button", { name: "答复" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("请先写一句答复");
    expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([]);
  });

  it("答复失败：页面内提示后端的原话，答复控件还在", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion()), {
      fail: { command_center_answer_request: "这个请求正在转达中" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "同意" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("这个请求正在转达中");
    expect(within(panel).getByRole("button", { name: "同意" })).toBeInTheDocument();
  });

  it("工具确认类请求：没有转述时显示请求自带的说明；只有同意 / 不同意 / 自由填写", async () => {
    const panel = await openWithDetail(
      withRequest(
        escalatedQuestion({
          kind: "approval",
          dispatcher_summary: null,
          dispatcher_suggestion: "approve",
          payload: { summary: "删除 dist 目录", tool: "rm", approval_kind: "shell" },
        }),
      ),
    );
    expect(within(panel).getByText("工具确认")).toBeInTheDocument();
    expect(within(panel).getByText("删除 dist 目录")).toBeInTheDocument();
    expect(within(panel).getByText("分派者建议：同意")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "同意" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "不同意" })).toBeInTheDocument();
    expect(within(panel).getByRole("textbox", { name: "答复" })).toBeInTheDocument();
  });

  it("后端少给字段（没有转述、没有选项）：仍能答复，不报错", async () => {
    const panel = await openWithDetail(
      withRequest(makeRequest({ state: "escalated", payload: null, dispatcher_summary: null })),
    );
    expect(within(panel).getByText("执行者提出一个问题")).toBeInTheDocument();
    expect(within(panel).queryByText(/^分派者建议：/)).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "同意" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
        { requestId: "req-1", answer: { kind: "approve" } },
      ]),
    );
  });

  it("处理失败的请求也给答复入口（兜底：由用户直接答复）", async () => {
    const panel = await openWithDetail(withRequest(escalatedQuestion({ state: "failed" })));
    expect(within(panel).getByText("分派者没能处理这项请求，你可以直接答复执行者。")).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "不同意" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_answer_request")).toHaveLength(1));
    await settle();
  });

  it("提问明确不接受自由填写：没有输入框", async () => {
    const request = escalatedQuestion();
    const panel = await openWithDetail(
      withRequest({ ...request, payload: { ...(request.payload ?? {}), allow_custom_text: false } }),
    );
    expect(within(panel).queryByRole("textbox", { name: "答复" })).toBeNull();
    expect(within(panel).getByRole("button", { name: "顺带改日志" })).toBeInTheDocument();
  });
});

describe("处理面板：步骤", () => {
  beforeEach(() => installBackend(invokeMock));

  it("疑似卡住：「步骤 N 疑似卡住」+ 多少分钟没有新进展 + 打断（两段式）/ 推进", async () => {
    const stuck = makeStep({
      id: "task-1-s2",
      position: 2,
      title: "接入登录页",
      status: "running",
      attention: "stuck",
      suspected_stuck: true,
      last_progress_at: Date.now() - 12 * MINUTE - 5_000,
    });
    const panel = await openWithDetail(
      makeDetail({
        steps: [makeStep(), stuck],
        task: makeTask({ status: "attention", attention_steps: 1 }),
      }),
    );
    const card = panel.querySelector('li[data-attention-step-id="task-1-s2"]') as HTMLElement;
    expect(within(card).getByText("步骤 2 疑似卡住")).toBeInTheDocument();
    expect(within(card).getByText("12 分钟没有新进展")).toBeInTheDocument();
    // 处理面板里没有「进入会话」。
    expect(within(card).queryByRole("button", { name: "进入会话" })).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "打断" }));
    expect(argsOf(invokeMock, "command_center_interrupt_step")).toEqual([]);
    fireEvent.click(within(card).getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_interrupt_step")).toEqual([{ stepId: "task-1-s2" }]);

    const advance = within(card).getByRole("button", { name: "推进" });
    await waitFor(() => expect(advance).not.toBeDisabled());
    fireEvent.click(advance);
    fireEvent.change(within(card).getByRole("textbox", { name: "推进" }), { target: { value: "继续" } });
    fireEvent.click(within(card).getByRole("button", { name: "发送" }));
    expect(argsOf(invokeMock, "command_center_advance_step")).toEqual([{ stepId: "task-1-s2", message: "继续" }]);
    await settle();
  });

  it("受阻 / 失败：原因 + 重试 / 跳过（两段式）/ 推进", async () => {
    const panel = await openWithDetail(
      makeDetail({
        steps: [
          makeStep({ id: "s-blk", position: 1, status: "blocked", attention: "blocked", error: "需要你决定用哪个库" }),
          makeStep({ id: "s-fail", position: 2, status: "failed", attention: "failed", error: "测试没过" }),
        ],
        task: makeTask({ status: "attention", attention_steps: 2 }),
      }),
    );
    const blocked = panel.querySelector('li[data-attention-step-id="s-blk"]') as HTMLElement;
    const failed = panel.querySelector('li[data-attention-step-id="s-fail"]') as HTMLElement;
    expect(within(blocked).getByText("步骤 1 受阻")).toBeInTheDocument();
    expect(within(blocked).getByText("需要你决定用哪个库")).toBeInTheDocument();
    expect(within(failed).getByText("步骤 2 失败")).toBeInTheDocument();

    fireEvent.click(within(blocked).getByRole("button", { name: "重试" }));
    expect(argsOf(invokeMock, "command_center_retry_step")).toEqual([{ stepId: "s-blk" }]);

    fireEvent.click(within(failed).getByRole("button", { name: "跳过" }));
    expect(argsOf(invokeMock, "command_center_skip_step")).toEqual([]);
    fireEvent.click(within(failed).getByRole("button", { name: CONFIRM }));
    expect(argsOf(invokeMock, "command_center_skip_step")).toEqual([{ stepId: "s-fail" }]);
    await settle();
  });

  it("答复正在转达：只留一条说明，没有答复控件", async () => {
    const panel = await openWithDetail(
      makeDetail({
        steps: [makeStep({ attention: "manual_review" })],
        open_requests: [makeRequest({ state: "answered" })],
        task: makeTask({ status: "attention", attention_steps: 1 }),
      }),
    );
    expect(within(panel).getByText("步骤 1 需要你答复")).toBeInTheDocument();
    expect(within(panel).getByText("你的答复正在转达执行者，请稍候。")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "同意" })).toBeNull();
  });
});

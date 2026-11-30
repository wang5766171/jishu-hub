/**
 * 新建任务表单（v0.10.0 需求2）：页面内校验、提交入参形状、分派模型只读不写。
 * 经真实页面操作（点「新建任务」打开表单），断言落在发给后端的命令与入参上。
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, commandsCalled, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { makeDetail, makeTask, sampleAgents, sampleModelOptions } from "@/features/command-center/__fixtures__/test-data";

const { invokeMock, agentState } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  agentState: { chatAgentId: "jishu-self" },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: agentState.chatAgentId, agents: [] }),
}));

// 用例末尾让点击触发的动作（异步）在 act 作用域里落定，避免状态更新落在 act 之外。
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const CREATED = makeTask({ id: "task-new", title: "给登录页加验证码", goal: "给登录页加验证码" });

function backend(overrides: Parameters<typeof installBackend>[1] = {}) {
  installBackend(invokeMock, {
    tasks: [],
    details: { "task-new": makeDetail({ task: CREATED }) },
    createTask: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal }),
    ...overrides,
  });
}

async function openForm() {
  render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  const goal = await screen.findByRole("textbox", { name: "要做成什么" });
  // 等默认的模型候选到位再操作（否则提交时模型还没选上）。
  await waitFor(() =>
    expect(
      (screen.getByRole("combobox", { name: "分派模型" }) as HTMLSelectElement).value,
    ).toBe("zhipu/glm-5.3"),
  );
  return goal;
}

function fillGoal(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "要做成什么" }), { target: { value: text } });
}

const WRITE_COMMANDS = ["set_active", "session_model_set"];

describe("新建任务表单", () => {
  beforeEach(() => {
    agentState.chatAgentId = "jishu-self";
    backend();
  });

  it("目标留空点「开始任务」：被页面内提示拦住，不发创建请求", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));

    expect(await screen.findByText("请填写要做成什么")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "要做成什么" })).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    // 点之前也没有提前发请求。
    expect(commandsCalled(invokeMock)).not.toContain("command_center_create_task");
  });

  it("默认值：审批方式全托管、分派智能体 = 当前聊天智能体、模型 = 它当前激活的模型、执行智能体 = 第一个", async () => {
    await openForm();

    expect(screen.getByRole("radiogroup", { name: "审批方式" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "全托管" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "智能审核" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("radio", { name: "人工审核" })).toHaveAttribute("aria-checked", "false");
    // 三档各带一句说明（全托管那句写明高风险操作仍会转给用户确认，评审 R5）。
    expect(
      screen.getByText(
        "不询问：分派者与执行者之间不互相确认，普通操作直接放行；高风险操作（删除文件、改动项目外的内容、推送、安装依赖等）仍会转给你确认",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("执行者可以询问，由分派者审核并决定怎么做")).toBeInTheDocument();
    expect(screen.getByText("执行者可以询问，经分派者转给你决定，结果由分派者转达")).toBeInTheDocument();

    expect(screen.getByRole("combobox", { name: "分派智能体" })).toHaveValue("jishu-self");
    expect(screen.getByRole("combobox", { name: "执行智能体" })).toHaveValue("jishu-self");
    expect(screen.getByRole("combobox", { name: "分派模型" })).toHaveValue("zhipu/glm-5.3");
    // 候选与聊天选模型同源：同一条命令、同一个入参。
    expect(argsOf(invokeMock, "get_model_picker_options")).toEqual([{ agentId: "jishu-self" }]);
    expect(argsOf(invokeMock, "get_active")).toEqual([{ agentId: "jishu-self" }]);
    expect(screen.getByText("不选 = 不限项目")).toBeInTheDocument();
  });

  it("「方案出来后直接开始执行」在任务输入框下面，默认不勾；勾上后提交带 autoRun: true；重新打开仍是没勾", async () => {
    const goal = await openForm();
    const box = () => screen.getByRole("checkbox", { name: "方案出来后直接开始执行" });
    expect(box()).not.toBeChecked();
    // 位置：在任务输入框那一块里、验收标准输入框之前。
    const goalBlock = screen.getByRole("textbox", { name: "要做成什么" }).closest("div");
    expect(goalBlock).not.toBeNull();
    expect(goalBlock).toContainElement(box());
    expect(goalBlock).not.toContainElement(screen.getByRole("textbox", { name: "验收标准" }));

    fireEvent.change(goal, { target: { value: "给登录页加验证码" } });
    fireEvent.click(box());
    expect(box()).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    expect(argsOf(invokeMock, "command_center_create_task")[0]).toMatchObject({ autoRun: true });

    // 重新打开表单：不记上次的选择。
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    await screen.findByRole("textbox", { name: "要做成什么" });
    expect(box()).not.toBeChecked();
    await settle();
  });

  it("提交：入参形状（审批档默认全托管、项目范围是数组、分派字段齐全），成功后收起表单并选中新任务", async () => {
    await openForm();
    fillGoal("  给登录页加验证码  ");
    fireEvent.change(screen.getByRole("textbox", { name: "验收标准" }), {
      target: { value: "登录必须先过验证码" },
    });
    fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    // 再点一次取消选中。
    fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));

    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    expect(argsOf(invokeMock, "command_center_create_task")[0]).toEqual({
      goal: "给登录页加验证码",
      acceptance: "登录必须先过验证码",
      projectScope: ["D:\\work\\beta"],
      tier: "full_auto",
      dispatcherAgentId: "jishu-self",
      dispatcherProvider: "zhipu",
      dispatcherModel: "glm-5.3",
      executorAgentId: "jishu-self",
      autoRun: false,
    });
    // 表单收起，新任务被选中并读它的详情。
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    expect(await screen.findByRole("heading", { name: "给登录页加验证码" })).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-new" }]);
  });

  it("没选项目 → projectScope 是空数组（不限）；验收标准留空 → null", async () => {
    await openForm();
    fillGoal("做点事");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    const input = argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>;
    expect(input.projectScope).toEqual([]);
    expect(input.acceptance).toBeNull();
    await settle();
  });

  it("改审批档 → tier 随之", async () => {
    await openForm();
    fillGoal("做点事");
    fireEvent.click(screen.getByRole("radio", { name: "人工审核" }));
    expect(screen.getByRole("radio", { name: "人工审核" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    expect((argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>).tier).toBe("manual_review");
    await settle();
  });

  it("换执行智能体 → executorAgentId 随之", async () => {
    await openForm();
    fillGoal("做点事");
    fireEvent.change(screen.getByRole("combobox", { name: "执行智能体" }), { target: { value: "claude_code" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    expect(
      (argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>).executorAgentId,
    ).toBe("claude_code");
    await settle();
  });

  it("换分派智能体 → 模型候选按新智能体重新取，默认是它的激活模型", async () => {
    backend({
      modelOptions: {
        "jishu-self": sampleModelOptions(),
        "claude_code": [{ value: "anthropic/opus", label: "Claude · opus", thinking_levels: ["off"], reasoning: false }],
      },
      activeModels: { "jishu-self": { provider: "zhipu", model: "glm-5.3" }, "claude_code": null },
    });
    await openForm();
    fireEvent.change(screen.getByRole("combobox", { name: "分派智能体" }), { target: { value: "claude_code" } });

    await waitFor(() => expect(screen.getByRole("combobox", { name: "分派模型" })).toHaveValue("anthropic/opus"));
    expect(argsOf(invokeMock, "get_model_picker_options")).toEqual([
      { agentId: "jishu-self" },
      { agentId: "claude_code" },
    ]);
    fillGoal("做点事");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    const input = argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>;
    expect(input.dispatcherAgentId).toBe("claude_code");
    expect(input.dispatcherProvider).toBe("anthropic");
    expect(input.dispatcherModel).toBe("opus");
    await settle();
  });

  it("智能体没有可选模型：显示「智能体默认模型」，分派的 provider / model 下发 null", async () => {
    backend({ modelOptions: { "jishu-self": [] } });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    const model = await screen.findByRole("combobox", { name: "分派模型" });
    await waitFor(() => expect(model).toBeDisabled());
    expect(within(model).getByRole("option", { name: "智能体默认模型" })).toBeInTheDocument();

    fillGoal("做点事");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    const input = argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>;
    expect(input.dispatcherProvider).toBeNull();
    expect(input.dispatcherModel).toBeNull();
  });

  it("当前聊天智能体不在可用清单里 → 分派智能体取第一个", async () => {
    agentState.chatAgentId = "some-other-agent";
    await openForm();
    expect(screen.getByRole("combobox", { name: "分派智能体" })).toHaveValue("jishu-self");
  });

  it("没有可用的智能体：提交被页面内提示拦住", async () => {
    backend({ agents: [] });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    await screen.findByRole("textbox", { name: "要做成什么" });
    fillGoal("做点事");
    // 候选清单到了按钮才可点（没到之前判不了有没有可用的智能体）。
    const start = screen.getByRole("button", { name: "开始任务" });
    await waitFor(() => expect(start).not.toBeDisabled());
    fireEvent.click(start);

    expect(await screen.findByText("没有可用的智能体，无法开始任务")).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("「取消」收起表单，不发请求", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
  });

  it("创建失败：错误显示在表单里（不弹窗）", async () => {
    backend({
      createTask: () => {
        throw "所选的项目范围里没有可用的项目";
      },
    });
    await openForm();
    fillGoal("做点事");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("所选的项目范围里没有可用的项目");
    expect(screen.getByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("全程只读模型候选：绝不调用 set_active / session_model_set", async () => {
    backend({
      modelOptions: {
        "jishu-self": sampleModelOptions(),
        "claude_code": sampleModelOptions(),
      },
      agents: [...sampleAgents(), { id: "codex", label: "Codex", usable: true, unusable_reason: null }],
    });
    await openForm();
    fillGoal("做点事");
    for (const agent of ["claude_code", "codex", "jishu-self"]) {
      fireEvent.change(screen.getByRole("combobox", { name: "分派智能体" }), { target: { value: agent } });
      fireEvent.change(screen.getByRole("combobox", { name: "分派模型" }), { target: { value: "zhipu/flash" } });
      fireEvent.change(screen.getByRole("combobox", { name: "执行智能体" }), { target: { value: agent } });
    }
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));

    const called = commandsCalled(invokeMock);
    for (const command of WRITE_COMMANDS) {
      expect(called, command).not.toContain(command);
    }
  });
});

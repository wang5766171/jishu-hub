/**
 * 新建任务表单（v0.10.0 需求2）：页面内校验、提交入参形状、分派模型只读不写。
 * 经真实页面操作（点「新建任务」打开表单），断言落在发给后端的命令与入参上。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, commandsCalled, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { openCreateFormUi, showBoardWithoutTask } from "@/features/command-center/__fixtures__/open-create-form";
import { START_INPUT_NAME } from "@/features/command-center/__fixtures__/start-page-stub";
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
afterEach(() => resetCenterViewForTests());
import { COMMAND_CENTER_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { __resetConfigCacheForTest, setPluginConfigForTest } from "@/features/session-kernel/plugins/config-plane";
import { makeDetail, makeTask, sampleAgents, sampleModelOptions } from "@/features/command-center/__fixtures__/test-data";
import { closePickers, openPicker, pick, pickerTrigger, pickerValue } from "@/features/command-center/__fixtures__/picker-helpers";
import { readCreateTaskDraft } from "@/features/command-center/create-task-draft";
import { writeLastSelection } from "@/features/command-center/last-selection";
import i18n from "@/i18n";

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

// 智能体头像：真的 AgentLogo 要主题提供者，这里换成只画记号的替身（图标有没有接上靠记号核对）。
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));
// 左栏「新建任务」先到会话页签的常规新会话页（发起页）：换成只照发起适配画的替身，这里只看表单。
vi.mock("@/pages/chat-page", async () => {
  const { ChatPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return { ChatPage: ChatPageStub };
});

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
  await openCreateFormUi();
  const goal = await screen.findByRole("textbox", { name: "要做成什么" });
  // 等两组默认的模型候选都到位再操作（否则提交时模型还没选上）。
  await waitFor(() => {
    expect(pickerValue("dispatcher", "model")).toBe("zhipu/glm-5.3");
    expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3");
  });
  return goal;
}

function fillGoal(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "要做成什么" }), { target: { value: text } });
}

const WRITE_COMMANDS = ["set_active", "session_model_set"];

describe("新建任务表单", () => {
  beforeEach(() => {
    agentState.chatAgentId = "jishu-self";
    // 「上次建任务选的」记在浏览器存储里：每条用例从没记过开始。
    window.localStorage.clear();
    backend();
  });

  it("智能体选择器带智能体图标：触发件上是选中的那个，候选项每项都带自己的（和会话区选智能体一样）；两张角色卡没有左侧彩边", async () => {
    await openForm();
    const trigger = pickerTrigger("dispatcher", "agent");
    expect(trigger.querySelector("[data-agent-logo]")?.getAttribute("data-agent-logo")).toBe(pickerValue("dispatcher", "agent"));
    const options = openPicker("dispatcher", "agent");
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option.querySelector("[data-agent-logo]")?.getAttribute("data-agent-logo")).toBe(option.getAttribute("data-option"));
    }
    closePickers();
    for (const role of ["dispatcher", "executor"] as const) {
      const card = document.querySelector(`[data-role-picker="${role}"]`) as HTMLElement;
      expect(card.className).not.toMatch(/\bborder-l(-|\b)/);
      expect(card.className).not.toMatch(/border-l-(primary|emerald)/);
    }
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

  it("默认值：审批方式全托管、分派智能体和执行智能体都是内置智能体、模型 = 它此刻的激活模型", async () => {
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

    // 默认值（v0.10.0 一页纸批注第 6 条，用户：「都默认为内置的jishu agent智能体」）：分派者、执行者
    // 都是内置智能体 + 它此刻的激活模型。
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
    expect(pickerValue("dispatcher", "model")).toBe("zhipu/glm-5.3");
    expect(pickerValue("executor", "agent")).toBe("jishu-self");
    expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3");
    // 候选与聊天选模型同源：同一条命令、同一个入参（两组各读一次）。左栏「新建任务」先经过会话页签的发起框，
    // 它取默认值时也读这两组——所以是发起框两组 + 表单两组。
    expect(argsOf(invokeMock, "get_model_picker_options")).toEqual([
      { agentId: "jishu-self" },
      { agentId: "jishu-self" },
      { agentId: "jishu-self" },
      { agentId: "jishu-self" },
    ]);
    expect(argsOf(invokeMock, "get_active")).toEqual([
      { agentId: "jishu-self" },
      { agentId: "jishu-self" },
      { agentId: "jishu-self" },
      { agentId: "jishu-self" },
    ]);
    expect(screen.getByText("不选 = 不限项目")).toBeInTheDocument();
  });

  it("分派者、执行者都默认是内置智能体（哪怕它不排在清单第一个）", async () => {
    backend({ agents: [...sampleAgents()].reverse() });
    await openForm();
    expect(pickerValue("executor", "agent")).toBe("jishu-self");
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
  });

  it("「默认是内置智能体」只认后端给的 builtin 标志，不认写死的 id；当前聊天智能体是别的也不影响（一页纸批注第 6 条）——收口批评审 R-B P1-2 / 二轮评审", async () => {
    const builtin = "my-builtin-engine";
    backend({
      agents: [
        { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
        { id: builtin, builtin: true, label: "内置引擎", usable: true, unusable_reason: null },
      ],
      modelOptions: { [builtin]: sampleModelOptions(), claude_code: sampleModelOptions() },
      activeModels: {
        [builtin]: { provider: "zhipu", model: "glm-5.3" },
        claude_code: { provider: "zhipu", model: "glm-5.3" },
      },
    });
    // 聊天页当前选的是另一个智能体：以前分派者跟着它走，现在分派者、执行者都是内置的那个。
    agentState.chatAgentId = "claude_code";
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await waitFor(() => expect(pickerValue("executor", "agent")).toBe(builtin));
    expect(pickerValue("dispatcher", "agent")).toBe(builtin);
  });

  it("默认审批档和「自动执行」默认勾不勾，跟着插件中心「任务指挥台」卡的设置走（一页纸批注第 5 条）；不认识的档位回落到全托管", async () => {
    __resetConfigCacheForTest();
    setPluginConfigForTest({ defaultTier: "smart_review", autoRunDefault: true }, COMMAND_CENTER_PLUGIN_ID);
    try {
      const goal = await openForm();
      expect(screen.getByRole("radio", { name: "智能审核" })).toHaveAttribute("aria-checked", "true");
      expect(screen.getByRole("checkbox", { name: "方案出来后直接开始执行" })).toBeChecked();
      // 人动过以人为准。
      fireEvent.click(screen.getByRole("radio", { name: "人工审核" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }));
      fireEvent.change(goal, { target: { value: "给登录页加验证码" } });
      fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
      await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
      expect(argsOf(invokeMock, "command_center_create_task")[0]).toMatchObject({ tier: "manual_review", autoRun: false });

      // 配置里的档位不认识（旧配置 / 手改坏了）：回落到第一档；自动执行没配 = 不勾。
      __resetConfigCacheForTest();
      setPluginConfigForTest({ defaultTier: "whatever" }, COMMAND_CENTER_PLUGIN_ID);
      cleanup();
      backend();
      await openForm();
      expect(screen.getByRole("radio", { name: "全托管" })).toHaveAttribute("aria-checked", "true");
      expect(screen.getByRole("checkbox", { name: "方案出来后直接开始执行" })).not.toBeChecked();
    } finally {
      __resetConfigCacheForTest();
    }
  });

  it("模型默认是智能体此刻的激活模型（不是候选的第一项）；换了执行智能体，执行模型跟着它走", async () => {
    backend({
      modelOptions: { "jishu-self": sampleModelOptions(), "claude_code": sampleModelOptions() },
      activeModels: {
        "jishu-self": { provider: "zhipu", model: "flash" },
        "claude_code": { provider: "zhipu", model: "glm-5.3" },
      },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await waitFor(() => {
      expect(pickerValue("dispatcher", "model")).toBe("zhipu/flash");
      expect(pickerValue("executor", "model")).toBe("zhipu/flash");
    });
    pick("executor", "agent", "claude_code");
    await waitFor(() => expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3"));
    // 分派者那组不受影响。
    expect(pickerValue("dispatcher", "model")).toBe("zhipu/flash");
    await settle();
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
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    expect(box()).not.toBeChecked();
    await settle();
  });

  it("Worktree 模式（v0.10.2 需求16）：勾上下发 worktreeMode: true，默认不勾", async () => {
    await openForm();
    const box = () => document.querySelector("[data-create-worktree]") as HTMLInputElement;
    expect(box()).not.toBeNull();
    expect(box()).not.toBeChecked();

    fillGoal("给登录页加验证码");
    fireEvent.click(box());
    expect(box()).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    expect(argsOf(invokeMock, "command_center_create_task")[0]).toMatchObject({ worktreeMode: true });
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
    executorProvider: "zhipu",
    executorModel: "glm-5.3",
    // 表单默认统一执行者（v0.10.1 需求4）；选「分步指定执行者」的用例见 command-center-executor-mode.test.tsx。
    worktreeMode: false,
    autoRun: false,
    // 「出方案改成一段」：表单按界面语言整理成的一段话，随建任务请求传给后端。
    firstMessage: "请安排这个任务。\n要做成什么：给登录页加验证码\n验收标准：登录必须先过验证码",
    });
    // 表单收起，新任务被选中并读它的详情。
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    // 详情页不再写一遍任务标题（标题栏的任务条里有）：详情落在新任务上就是选中了它。表单在「看板」页签里，
    // 建完还停在看板（装包后第九轮反馈：选任务不动页签）。
    await waitFor(() =>
      expect(document.querySelector('[data-task-view="board"][data-task-id="task-new"]')).not.toBeNull(),
    );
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

  it("项目范围多了不把表单撑高：默认只列前 6 个、限高不滚 +「展开全部（共 N 个）」；展开后全部列出、限高可滚；已选的排最前，收起后也看得到", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      path: `D:\\work\\p${String(i).padStart(2, "0")}`,
      name: `p${String(i).padStart(2, "0")}`,
      display_name: `项目${String(i).padStart(2, "0")}`,
    }));
    backend({ projects: many });
    await openForm();
    // 外层 fieldset 也叫「项目范围」（legend），按锚点取里面那一排胶囊
    const group = () => document.querySelector("[data-create-scope]") as HTMLElement;
    const chips = () => within(group()).getAllByRole("button");
    // 折叠钮也按锚点取：它自己的名字是「展开全部 / 收起」，但按名字在整页找会撞上任务侧栏的
    // 「收起侧栏」钮（那个钮 v0.10.1 起有了名字）——查整页里「名字像的」本来就不是这个表单的东西
    const toggle = () => document.querySelector("[data-create-scope-toggle]") as HTMLElement;

    // 收着：只画前 6 个，多出来的不在页面上（高度有上限、不出滚动条）
    expect(chips().map((chip) => chip.textContent)).toEqual(["项目00", "项目01", "项目02", "项目03", "项目04", "项目05"]);
    expect(group().className).toMatch(/\bmax-h-24\b/);
    expect(group().className).toMatch(/\boverflow-hidden\b/);
    expect(toggle()).toHaveTextContent("展开全部（共 30 个）");
    expect(toggle()).toHaveAttribute("aria-expanded", "false");

    // 展开：全部列出，限高、可滚
    fireEvent.click(toggle());
    expect(chips()).toHaveLength(30);
    expect(group().className).toMatch(/\bmax-h-56\b/);
    expect(group().className).toMatch(/\boverflow-y-auto\b/);
    expect(toggle()).toHaveTextContent("收起");
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(within(group()).getByRole("button", { name: "项目20" }));

    // 收起：已选的排最前，看得到自己选了什么；提交时选择还在
    fireEvent.click(toggle());
    expect(chips()).toHaveLength(6);
    expect(chips()[0]).toHaveTextContent("项目20");
    expect(chips()[0]).toHaveAttribute("aria-pressed", "true");
    fillGoal("做点事");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    expect((argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>).projectScope).toEqual([
      "D:\\work\\p20",
    ]);
  });

  it("项目不超过 6 个：没有展开按钮，全部列出，不限高", async () => {
    await openForm();
    expect(document.querySelector("[data-create-scope-toggle]")).toBeNull();
    const group = document.querySelector("[data-create-scope]") as HTMLElement;
    expect(within(group).getAllByRole("button").map((chip) => chip.textContent)).toEqual(["alpha", "beta"]);
    expect(group.className).not.toMatch(/max-h-/);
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
    pick("executor", "agent", "claude_code");
    // 换了执行智能体：模型候选按新智能体重新取，默认是它的激活模型（这里读到的还是 zhipu / glm-5.3）。
    await waitFor(() => expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3"));
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    const input = argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>;
    expect(input.executorAgentId).toBe("claude_code");
    expect(input.executorProvider).toBe("zhipu");
    expect(input.executorModel).toBe("glm-5.3");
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
    pick("dispatcher", "agent", "claude_code");

    await waitFor(() => expect(pickerValue("dispatcher", "model")).toBe("anthropic/opus"));
    // 换了分派智能体：只重新取它的候选（执行者那组不动）。
    const reads = argsOf(invokeMock, "get_model_picker_options");
    expect(reads[reads.length - 1]).toEqual({ agentId: "claude_code" });
    expect(reads.filter((call) => (call as { agentId?: string }).agentId === "claude_code")).toHaveLength(1);
    // 执行者那组没受影响。
    expect(pickerValue("executor", "agent")).toBe("jishu-self");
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
    await openCreateFormUi();
    // 触发件上直接写「智能体默认模型」、不可点。
    await waitFor(() => expect(pickerTrigger("dispatcher", "model")).toBeDisabled());
    expect(pickerTrigger("dispatcher", "model")).toHaveTextContent("智能体默认模型");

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
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
  });

  it("没有可用的智能体：提交被页面内提示拦住", async () => {
    backend({ agents: [] });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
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

  it("「取消」收起表单、草稿不要了，不发请求", async () => {
    await openForm();
    fillGoal("做到一半的事");
    await settle();
    expect(readCreateTaskDraft()).toMatchObject({ goal: "做到一半的事" });
    // v0.10.1 需求1 A2-3：「取消」是描边的次级按钮，和同一行的「开始任务」同高同字号
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(cancel).toHaveAttribute("data-variant", "outline");
    const start = screen.getByRole("button", { name: "开始任务" });
    expect(start).toHaveAttribute("data-variant", "default");
    expect(cancel).toHaveAttribute("data-size", start.getAttribute("data-size"));
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    expect(readCreateTaskDraft()).toBeNull();
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
  });

  it("按 Esc 收起表单（等于点「取消」），不发请求（v0.10.1 需求1 A2-2：浮层和表单一律 Esc 可关）", async () => {
    await openForm();
    // 真人是在聚焦的输入框上按 Esc、再冒泡上去的——从输入框上派发
    fireEvent.keyDown(screen.getByRole("textbox", { name: "要做成什么" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
  });

  it("点到表单外面不收起：填了一半的表单，点到外面就没了太伤人（只留 Esc）", async () => {
    await openForm();
    fireEvent.mouseDown(document.body);
    expect(screen.getByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
  });

  it("表单里的下拉开着时按 Esc：只关下拉，表单不动；再按一次才收起表单", async () => {
    await openForm();
    const options = openPicker("dispatcher", "agent");
    expect(options.length).toBeGreaterThan(0);

    // 下拉开着：这一次 Esc 归下拉
    fireEvent.keyDown(document.body, { key: "Escape" });
    await settle();
    expect(options[0]).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();

    // 下拉关了：这一次才归表单
    fireEvent.keyDown(screen.getByRole("textbox", { name: "要做成什么" }), { key: "Escape" });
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

  it("CU-33 操作失败是三段式，字段旁的短提示照旧一行红字（v0.10.1 需求1 A3-1）", async () => {
    backend({
      createTask: () => {
        throw "[scope_empty]所选的项目范围里没有可用的项目";
      },
    });
    await openForm();
    fillGoal("做点事");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));

    const notice = (await screen.findByRole("alert")) as HTMLElement;
    expect(notice).toHaveAttribute("data-error-notice");
    expect(notice.querySelector('[data-error-part="what"]')).toHaveTextContent("没能建成这个任务");
    expect(notice.querySelector('[data-error-part="why"]')).toHaveTextContent("所选的项目范围里没有可用的项目");
    expect(notice.querySelector('[data-error-part="how"]')?.textContent).toMatch(/开始任务/);
    // 机器前缀洗掉了：原话留在技术信息里，默认收起
    expect(notice.querySelector('[data-error-part="details"]')).not.toHaveAttribute("open");
    expect(notice.querySelector("[data-error-details-text]")).toHaveTextContent("[scope_empty]所选的项目范围里没有可用的项目");

    // 字段没填：照旧是一行红字，不是三段式
    fireEvent.change(screen.getByRole("textbox", { name: "要做成什么" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    const hint = await screen.findByText("请填写要做成什么");
    expect(hint).toHaveClass("text-(--state-err-ink)");
    expect(hint.closest("[data-error-notice]")).toBeNull();
  });

  it("分派者、执行者各一组「智能体 + 模型」：各有角色名和一句说明、不是浏览器原生下拉；不能选的智能体带原因且不可点（公司实测反馈轮第 3 条）", async () => {
    backend({
      agents: [
        { id: "jishu-self", builtin: true, label: "Jishu-self", usable: true, unusable_reason: null },
        { id: "missing", builtin: false, label: "没装的", usable: false, unusable_reason: "not_installed" },
      ],
    });
    await openForm();
    const dispatcher = document.querySelector('[data-role-picker="dispatcher"]') as HTMLElement;
    const executor = document.querySelector('[data-role-picker="executor"]') as HTMLElement;
    expect(within(dispatcher).getByText("分派者")).toBeInTheDocument();
    expect(within(dispatcher).getByText("拆方案、复核每一步、裁决执行者的请求")).toBeInTheDocument();
    expect(within(executor).getByText("执行者")).toBeInTheDocument();
    expect(within(executor).getByText("按步骤动手做")).toBeInTheDocument();
    // 两组一眼分得开：角色名的文字不同。
    expect(dispatcher.querySelector("[data-role-title]")).toHaveTextContent("分派者");
    expect(executor.querySelector("[data-role-title]")).toHaveTextContent("执行者");
    // 不是原生下拉：表单里没有 <select>；四个触发件都是「按钮 + 弹层」。
    expect(document.querySelector("form select")).toBeNull();
    for (const role of ["dispatcher", "executor"] as const) {
      for (const kind of ["agent", "model"] as const) {
        expect(pickerTrigger(role, kind).tagName).toBe("BUTTON");
        expect(pickerTrigger(role, kind)).toHaveAttribute("aria-haspopup", "listbox");
      }
    }
    // 不能选的智能体：列出来、名字后面写原因、不可点；能选的没有原因后缀。
    const options = openPicker("executor", "agent");
    const missing = options.find((option) => option.dataset.option === "missing");
    const usable = options.find((option) => option.dataset.option === "jishu-self");
    expect(missing).toHaveTextContent("没装的（未安装）");
    expect(missing).toBeDisabled();
    expect(usable).toHaveTextContent("Jishu-self");
    expect(usable).not.toBeDisabled();
    closePickers();
    await settle();
  });

  it("记住上次选的：建任务成功后记下两组；再打开表单带出来，仍可改；上次选的智能体现在不可用 → 回到默认规则，模型还在候选里就照样带出（公司实测反馈轮第 3 条）", async () => {
    backend({
      modelOptions: { "jishu-self": sampleModelOptions(), "claude_code": sampleModelOptions() },
      agents: [...sampleAgents(), { id: "codex", builtin: false, label: "Codex", usable: true, unusable_reason: null }],
    });
    await openForm();
    pick("dispatcher", "model", "zhipu/flash");
    pick("executor", "agent", "claude_code");
    await waitFor(() => expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3"));
    pick("executor", "model", "zhipu/flash");
    fillGoal("做点事");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    // 提交的执行模型就是执行者那一组选的。
    expect(argsOf(invokeMock, "command_center_create_task")[0]).toMatchObject({
      dispatcherProvider: "zhipu",
      dispatcherModel: "flash",
      executorAgentId: "claude_code",
      executorProvider: "zhipu",
      executorModel: "flash",
    });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    await settle();

    // 再打开表单：带出上次那一组。
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await waitFor(() => {
      expect(pickerValue("dispatcher", "model")).toBe("zhipu/flash");
      expect(pickerValue("executor", "agent")).toBe("claude_code");
      expect(pickerValue("executor", "model")).toBe("zhipu/flash");
    });
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
    // 仍可改。
    pick("executor", "model", "zhipu/glm-5.3");
    expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3");
    await settle();
    cleanup();

    // 上次选的执行智能体现在不在清单里了：执行者回到内置智能体；模型还在候选里，照样带出。
    backend({ modelOptions: { "jishu-self": sampleModelOptions() }, agents: [sampleAgents()[0]] });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await waitFor(() => expect(pickerValue("executor", "agent")).toBe("jishu-self"));
    await waitFor(() => expect(pickerValue("executor", "model")).toBe("zhipu/flash"));
    expect(pickerValue("dispatcher", "model")).toBe("zhipu/flash");
    await settle();
  });

  it("草稿只记人动过的：选了分派者、写了目标，切走再回来——分派者还是选的那个、目标还在；没选过的模型和执行者按规则重新带", async () => {
    backend({
      modelOptions: { "jishu-self": sampleModelOptions(), "claude_code": sampleModelOptions() },
    });
    await openForm();
    pick("dispatcher", "agent", "claude_code");
    await waitFor(() => expect(pickerTrigger("dispatcher", "model")).not.toBeDisabled());
    fillGoal("做到一半的事");
    await settle();
    // 草稿里：目标和人选的分派者在；按规则带出来的默认值（分派模型、执行者）不在。
    expect(readCreateTaskDraft()).toMatchObject({
      goal: "做到一半的事",
      dispatcherAgentId: "claude_code",
      dispatcherModelValue: "",
      executorAgentId: null,
      executorModelValue: "",
    });
    cleanup();

    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toHaveValue("做到一半的事");
    await waitFor(() => expect(pickerValue("dispatcher", "model")).toBe("zhipu/glm-5.3"));
    expect(pickerValue("dispatcher", "agent")).toBe("claude_code");
    expect(pickerValue("executor", "agent")).toBe("jishu-self");
    await settle();
  });

  it("只是进过一次表单、什么都没动：切走再回来，分派者和模型跟着「上次选的」重新带（不被没动过的默认值定住）", async () => {
    await openForm();
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
    await settle();
    cleanup();

    // 期间在发起页建了一个任务，「上次选的」换了。（这里不再重装后端——重装会把草稿清掉，这条用例就没东西可测了。）
    writeLastSelection({
      dispatcher: { agentId: "claude_code", modelValue: "zhipu/flash" },
      executor: { agentId: "jishu-self", modelValue: "zhipu/glm-5.3" },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await waitFor(() => {
      expect(pickerValue("dispatcher", "agent")).toBe("claude_code");
      expect(pickerValue("dispatcher", "model")).toBe("zhipu/flash");
    });
    expect(screen.getByRole("textbox", { name: "要做成什么" })).toHaveValue("");
    await settle();
  });

  it("模型候选还在读的时候不能提交：「开始任务」灰着、提交表单也不发请求（不然模型两项会按空下发，和读完之后显示的不一样）；读完照常", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_model_picker_options") await gate;
      return installed(cmd, args);
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    // 智能体清单到了、两组模型候选还在读：能填目标，不能提交。
    await waitFor(() => expect(pickerTrigger("dispatcher", "model")).toBeDisabled());
    fillGoal("做点事");
    const start = screen.getByRole("button", { name: "开始任务" });
    expect(start).toBeDisabled();
    fireEvent.submit(screen.getByRole("textbox", { name: "要做成什么" }).closest("form")!);
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);

    await act(async () => {
      release();
    });
    await waitFor(() => expect(start).not.toBeDisabled());
    fireEvent.click(start);
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    await settle();
  });

  it("全程只读模型候选：绝不调用 set_active / session_model_set", async () => {
    backend({
      modelOptions: {
        "jishu-self": sampleModelOptions(),
        "claude_code": sampleModelOptions(),
      },
      agents: [...sampleAgents(), { id: "codex", builtin: false, label: "Codex", usable: true, unusable_reason: null }],
    });
    await openForm();
    fillGoal("做点事");
    for (const agent of ["claude_code", "codex", "jishu-self"]) {
      pick("dispatcher", "agent", agent);
      // 换了智能体，模型候选重新取：等取回来（触发件不再「读取中」）再选。
      await waitFor(() => expect(pickerTrigger("dispatcher", "model")).not.toBeDisabled());
      pick("dispatcher", "model", "zhipu/flash");
      pick("executor", "agent", agent);
    }
    // 最后一次换智能体之后模型候选要重读：读完「开始任务」才可点。
    await waitFor(() => expect(screen.getByRole("button", { name: "开始任务" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));

    const called = commandsCalled(invokeMock);
    for (const command of WRITE_COMMANDS) {
      expect(called, command).not.toContain(command);
    }
  });
});

// v0.10.1 需求1：每个面都要过「加载中」镜头。这张表单刚打开的那几秒里项目、智能体、模型候选还在读——
// 读到之前不能把「还没读到」画成结果（真机上量过：开发实例上表单出来后 2～8 秒「开始任务」才可点）。
describe("新建任务表单：候选还在读的时候", () => {
  beforeEach(() => {
    agentState.chatAgentId = "jishu-self";
    window.localStorage.clear();
    backend();
  });

  /** 让「项目清单」「智能体清单」两条命令先不回，调返回的 release() 才回——模拟刚打开应用、清单还在读。 */
  function holdCandidates(): () => void {
    const inner = invokeMock.getMockImplementation() as (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "command_center_projects" || cmd === "command_center_agents" ? gate.then(() => inner(cmd, args)) : inner(cmd, args),
    );
    return release;
  }

  const scopeField = () => document.querySelector("[data-create-scope]")?.closest("fieldset") as HTMLElement;

  it("项目范围和两组选择器在候选还在读时画占位（骨架条 / 「读取中…」选择器），不把「还没读到」画成「没有可选的项目」「智能体默认模型」；读到之后才按真实情况显示", async () => {
    const release = holdCandidates();
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    // 应当红在哪（改动之前）：项目范围下面写的是「没有可选的项目，将按不限项目创建」；智能体选择器是「智能体智能体」、模型选择器是「模型智能体默认模型」。
    // 需求27 批次03：候选还在读时提示位画小骨架条，不再写「读取中…」文字（「还没读到」不下「没有可选的项目」的结论不变）。
    expect(scopeField().querySelector('[data-slot="skeleton"]')).not.toBeNull();
    expect(scopeField()).not.toHaveTextContent("没有可选的项目");
    for (const role of ["dispatcher", "executor"] as const) {
      expect(pickerTrigger(role, "agent")).toHaveTextContent(/^智能体读取中…$/);
      expect(pickerTrigger(role, "model")).toHaveTextContent(/^模型读取中…$/);
      expect(pickerTrigger(role, "agent")).toBeDisabled();
      expect(pickerTrigger(role, "model")).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: "开始任务" })).toBeDisabled();

    // 清单到了：按真实情况显示，占位话一个不剩。
    await act(async () => {
      release();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "开始任务" })).not.toBeDisabled());
    expect(scopeField().querySelectorAll('[role="group"] button').length).toBeGreaterThan(0);
    expect(scopeField()).toHaveTextContent("不选 = 不限项目");
    expect(scopeField()).not.toHaveTextContent("读取中…");
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
    expect(pickerValue("dispatcher", "model")).toBe("zhipu/glm-5.3");
    expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3");
  });

  it("清单读到了、确实一个项目都没有：才写「没有可选的项目」", async () => {
    backend({ projects: [] });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await waitFor(() => expect(screen.getByRole("button", { name: "开始任务" })).not.toBeDisabled());
    expect(scopeField()).toHaveTextContent("没有可选的项目，将按不限项目创建");
    expect(scopeField()).not.toHaveTextContent("读取中…");
  });
});

// 「出方案改成一段」（用户 2026-12-11 裁决）：看板发起在后台走「在会话里发起」同一条路——表单按
// **界面语言**把目标 / 验收标准整理成一段话，随建任务请求传给后端（`firstMessage`），主智能体照它出方案。
describe("新建任务表单：整理给主智能体的第一句话", () => {
  beforeEach(() => {
    agentState.chatAgentId = "jishu-self";
    window.localStorage.clear();
    backend();
  });

  const submittedFirstMessage = async (): Promise<unknown> => {
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
    return (argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>).firstMessage;
  };

  it("中文界面：目标与验收标准都在那段话里（两栏都是去掉首尾空白之后的值）", async () => {
    const goal = await openForm();
    fireEvent.change(goal, { target: { value: "  给登录页加验证码  " } });
    fireEvent.change(screen.getByRole("textbox", { name: "验收标准" }), {
      target: { value: " 登录必须先过验证码 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    expect(await submittedFirstMessage()).toBe(
      "请安排这个任务。\n要做成什么：给登录页加验证码\n验收标准：登录必须先过验证码",
    );
    await settle();
  });

  it("中文界面：验收标准空着用「不填，由你来定」那句", async () => {
    const goal = await openForm();
    fireEvent.change(goal, { target: { value: "给登录页加验证码" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    expect(await submittedFirstMessage()).toBe(
      "请安排这个任务。\n要做成什么：给登录页加验证码\n验收标准：不填，由你来定",
    );
    await settle();
  });

  it("英文界面：那段话是英文（界面文字走词典，英文下不出现汉字）", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
      // 英文界面：打开动作也照英文文案来（openCreateFormUi 认的是中文标签）。
      fireEvent.click(screen.getByRole("button", { name: "New task" }));
      await screen.findByRole("textbox", { name: START_INPUT_NAME });
      await showBoardWithoutTask();
      const goal = await screen.findByRole("textbox", { name: "What to get done" });
      // 候选（项目 / 智能体 / 模型）到齐「Start task」才可点（选择器夹具认的是中文标签，这里看提交钮）。
      const start = screen.getByRole("button", { name: "Start task" });
      await waitFor(() => expect(start).not.toBeDisabled());
      fireEvent.change(goal, { target: { value: "Add a captcha to the login page" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Acceptance criteria" }), {
        target: { value: "Login must pass the captcha check" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Start task" }));
      const first = await submittedFirstMessage();
      expect(first).toBe(
        "Please set up this task.\nGoal: Add a captcha to the login page\nAcceptance criteria: Login must pass the captcha check",
      );
      expect(first).not.toMatch(/[\u3400-\u9fff]/);
      await settle();
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });
});

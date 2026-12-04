/**
 * 在会话里直接发起任务（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户：「进入任务控制台，默认改为进入会话tab，
 * 可以通过会话直接发起任务」；裁决：「是取默认值」）。经真实页面操作，断言落在发给后端的命令与入参上。
 * 用例：tests/06-测试清单.md §二十七 ST-G1 ~ ST-G12（VW-G2 / VW-G3 是评审修复轮补的）。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, commandsCalled, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { getViewMode, resetCenterViewForTests, setViewMode } from "@/features/command-center/command-center-view";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { COMMAND_CENTER_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { __resetConfigCacheForTest, setPluginConfigForTest } from "@/features/session-kernel/plugins/config-plane";
import { makeDetail, makeTask, sampleModelOptions } from "@/features/command-center/__fixtures__/test-data";

afterEach(() => resetCenterViewForTests());

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));
// 会话页只留记号：这里看的是「发起之后落到了哪个任务的会话上」。
vi.mock("@/pages/chat-page", () => ({
  ChatPage: ({ navigateToSession }: { navigateToSession?: string | null }) => (
    <div data-testid="chat-page" data-session={navigateToSession} />
  ),
}));

const STARTED = makeTask({ id: "task-new", title: "给登录页加验证码", goal: "给登录页加验证码", status: "pending" });

const DEFAULTS = {
  goal: "给登录页加验证码",
  acceptance: null,
  projectScope: [],
  tier: "full_auto",
  dispatcherAgentId: "jishu-self",
  dispatcherProvider: "zhipu",
  dispatcherModel: "glm-5.3",
  executorAgentId: "jishu-self",
  executorProvider: "zhipu",
  executorModel: "glm-5.3",
  autoRun: false,
};

function backend(overrides: Parameters<typeof installBackend>[1] = {}) {
  installBackend(invokeMock, {
    tasks: [],
    details: { "task-new": makeDetail({ task: STARTED, steps: [] }) },
    leadSessions: { "task-new": { task_id: "task-new", session_id: "lead-1", project_path: "", project_encoded: "", agent_id: "jishu-self" } },
    ...overrides,
  });
}

function renderPage() {
  return render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
}

const input = () => screen.getByRole("textbox", { name: "想完成什么" });
const send = () => screen.getByRole("button", { name: "发送" });

/** 等发起框出来（任务清单到了）、打上目标、等两组默认的模型候选都到位（发送钮可点）。 */
async function ready() {
  await screen.findByRole("textbox", { name: "想完成什么" });
  fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
  await waitFor(() => expect(send()).not.toBeDisabled());
}

describe("在会话里直接发起任务", () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetConfigCacheForTest();
    backend();
  });

  it("ST-G1 「会话」页签里没选任务：右栏是一句话发起任务——一句引导、输入框、「填写表单新建」、发送钮（空内容不能发）", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "想完成什么？直接说" })).toBeInTheDocument();
    expect(screen.getByText("一句话就是一个任务：主智能体会先和你确认验收标准，再出方案。")).toBeInTheDocument();
    expect(input()).toHaveAttribute("placeholder", "例如：给登录页加验证码，并补上测试");
    expect(input()).toHaveFocus();
    expect(send()).toBeDisabled();
    expect(screen.getByRole("button", { name: "填写表单新建" })).toBeInTheDocument();
    // 没有弹窗，也没有「还没有任务」的引导（那是看板页签的）。
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/还没有任务/)).toBeNull();
  });

  it("ST-G2 回车发送：按新建任务的默认值建任务，那句话是任务目标、验收标准不带；发完落到新任务的会话上", async () => {
    renderPage();
    await ready();
    fireEvent.change(input(), { target: { value: "  给登录页加验证码  " } });
    expect(send()).not.toBeDisabled();
    fireEvent.keyDown(input(), { key: "Enter" });

    await waitFor(() => expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toHaveLength(1));
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")[0]).toEqual(DEFAULTS);
    // 走的是「从会话发起」这一条，不是表单那一条（那条一建好就请分派者拆步骤）。
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    // 全程只读模型候选：不写激活模型、不写会话模型。
    const called = commandsCalled(invokeMock);
    expect(called).not.toContain("set_active");
    expect(called).not.toContain("session_model_set");

    // 发完：发起框收起，页面落在新任务的「会话」页签上（主智能体正在回答那句话）。
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "想完成什么" })).toBeNull());
    // 详情读到之后才有任务页签的外壳（读之前主区是读取中的骨架）。
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-new"]')).not.toBeNull());
    expect(await screen.findByTestId("chat-page")).toHaveAttribute("data-session", "lead-1");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-new" }]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("ST-G3 Shift+回车换行、不发送；输入法组合中的回车不发送；只有空白不能发", async () => {
    renderPage();
    await ready();
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    fireEvent.change(input(), { target: { value: "   " } });
    expect(send()).toBeDisabled();
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.submit(input().closest("form")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toEqual([]);
  });

  it("ST-G4 「填写表单新建」打开新建任务表单（可选项目范围之类），不发请求", async () => {
    renderPage();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "填写表单新建" }));
    expect(await screen.findByRole("textbox", { name: "要做成什么" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "想完成什么" })).toBeNull();
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toEqual([]);
  });

  it("ST-G5 没有能用于任务的智能体：说一句怎么办，发送钮不能点", async () => {
    backend({ agents: [] });
    renderPage();
    expect(await screen.findByText("还没有能用于任务的智能体：先在设置里安装或启用一个。")).toBeInTheDocument();
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    expect(send()).toBeDisabled();
    fireEvent.submit(input().closest("form")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toEqual([]);
  });

  it("ST-G6 发起失败：错误显示在发起框里（不弹窗），打的那句话还在", async () => {
    backend({ fail: { command_center_start_task_from_conversation: "所选的项目范围里没有可用的项目" } });
    renderPage();
    await ready();
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    fireEvent.click(send());
    expect(await screen.findByRole("alert")).toHaveTextContent("所选的项目范围里没有可用的项目");
    expect(input()).toHaveValue("给登录页加验证码");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ST-G7 默认值和新建表单同源：审批档、「自动执行」跟着插件中心「任务指挥台」卡的设置走；上次建任务选的两组也带出来", async () => {
    setPluginConfigForTest({ defaultTier: "smart_review", autoRunDefault: true }, COMMAND_CENTER_PLUGIN_ID);
    window.localStorage.setItem(
      "jishu-hub.command-center.last-selection.v1",
      JSON.stringify({
        dispatcher: { agentId: "jishu-self", modelValue: "zhipu/flash" },
        executor: { agentId: "claude_code", modelValue: "zhipu/glm-5.3" },
      }),
    );
    backend({
      modelOptions: { "jishu-self": sampleModelOptions(), claude_code: sampleModelOptions() },
      activeModels: {
        "jishu-self": { provider: "zhipu", model: "glm-5.3" },
        claude_code: { provider: "zhipu", model: "glm-5.3" },
      },
    });
    renderPage();
    await ready();
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    fireEvent.click(send());
    await waitFor(() => expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toHaveLength(1));
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")[0]).toEqual({
      ...DEFAULTS,
      tier: "smart_review",
      autoRun: true,
      dispatcherModel: "flash",
      executorAgentId: "claude_code",
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("ST-G8 候选还没到齐（智能体清单没回来）时不能发：不发带着空值的请求", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_agents") {
        await gate;
      }
      return installed(cmd, args);
    });
    renderPage();
    await screen.findByRole("textbox", { name: "想完成什么" });
    fireEvent.change(screen.getByRole("textbox", { name: "想完成什么" }), { target: { value: "给登录页加验证码" } });
    // 任务清单到了（发起框出来了）、智能体清单没到：不能发。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(send()).toBeDisabled();
    fireEvent.submit(screen.getByRole("textbox", { name: "想完成什么" }).closest("form")!);
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toEqual([]);
    await act(async () => {
      release();
    });
    await ready();
    expect(send()).not.toBeDisabled();
  });

  it("ST-G7b 默认的智能体没有可选模型（或读不到候选）：照样能发，模型那两项按表单的规矩下发空（用智能体自己的默认模型）", async () => {
    backend({ modelOptions: { "jishu-self": [] }, activeModels: { "jishu-self": null } });
    renderPage();
    await ready();
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    fireEvent.click(send());
    await waitFor(() => expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toHaveLength(1));
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")[0]).toEqual({
      ...DEFAULTS,
      dispatcherProvider: null,
      dispatcherModel: null,
      executorProvider: null,
      executorModel: null,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("落在哪个页签：默认页签在选中任务那一刻定，只在一次打开里算数", () => {
  const A = makeTask({ id: "task-1", title: "任务甲", updated_at: 20 });
  const B = makeTask({ id: "task-2", title: "任务乙", updated_at: 10 });
  const details = {
    "task-1": makeDetail({ task: A, steps: [] }),
    "task-2": makeDetail({ task: B, steps: [] }),
  };
  const chatView = (taskId: string) => document.querySelector(`[data-task-view="chat"][data-task-id="${taskId}"]`);

  beforeEach(() => {
    window.localStorage.clear();
    __resetConfigCacheForTest();
    backend({ tasks: [A, B], details });
  });

  it("VW-G2 在看板上离开、再进来：还是落在会话页签（「进过哪个任务」不跨次记）", async () => {
    const first = renderPage();
    await waitFor(() => expect(chatView("task-1")).not.toBeNull());
    await showBoard("task-1");
    expect(getViewMode()).toBe("board");

    first.unmount();
    renderPage();
    await waitFor(() => expect(chatView("task-1")).not.toBeNull());
    expect(getViewMode()).toBe("chat");
  });

  it("VW-G3 点了另一个任务马上点「看板」：它的详情后到，也不把页签拨回会话", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_get_task" && args?.taskId === "task-2") await gate;
      return installed(cmd, args);
    });
    renderPage();
    await waitFor(() => expect(chatView("task-1")).not.toBeNull());

    fireEvent.click(screen.getByText("任务乙"));
    expect(getViewMode()).toBe("chat");
    act(() => setViewMode("board"));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(getViewMode()).toBe("board");
  });
});

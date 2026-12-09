/**
 * 新建任务表单的「执行者方式」（v0.10.1 需求4「按步骤指定执行智能体」S1，决策清单 D2；用例 B01-CG-5）：
 * 默认「统一执行者」，和以前完全一样；选「分步指定执行者」时「方案出来后直接开始执行」置灰并写明原因，
 * 提交时 `autoRun` 恒为 false。经真实页面操作（点「新建任务」打开表单），断言落在发给后端的入参上。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
afterEach(() => cleanup());
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
afterEach(() => resetCenterViewForTests());
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { openCreateFormUi } from "@/features/command-center/__fixtures__/open-create-form";
import { readCreateTaskDraft } from "@/features/command-center/create-task-draft";
import { pickerValue } from "@/features/command-center/__fixtures__/picker-helpers";
import { makeDetail, makeTask } from "@/features/command-center/__fixtures__/test-data";
import { COMMAND_CENTER_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { __resetConfigCacheForTest, setPluginConfigForTest } from "@/features/session-kernel/plugins/config-plane";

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
vi.mock("@/pages/chat-page", async () => {
  const { ChatPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return { ChatPage: ChatPageStub };
});

const settle = async () => {
  await Promise.resolve();
};

const CREATED = makeTask({ id: "task-new", title: "给登录页加验证码", goal: "给登录页加验证码" });

async function openForm() {
  installBackend(invokeMock, {
    tasks: [],
    details: { "task-new": makeDetail({ task: CREATED }) },
    createTask: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal }),
  });
  render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
  await openCreateFormUi();
  const goal = await screen.findByRole("textbox", { name: "要做成什么" });
  await waitFor(() => {
    expect(pickerValue("dispatcher", "model")).toBe("zhipu/glm-5.3");
    expect(pickerValue("executor", "model")).toBe("zhipu/glm-5.3");
  });
  return goal;
}

const autoRun = () => screen.getByRole("checkbox", { name: "方案出来后直接开始执行" });
const mode = (name: string) => screen.getByRole("radio", { name });

async function submit(goal: HTMLElement) {
  fireEvent.change(goal, { target: { value: "给登录页加验证码" } });
  fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
  await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toHaveLength(1));
  return argsOf(invokeMock, "command_center_create_task")[0] as Record<string, unknown>;
}

describe("新建任务表单：执行者方式", () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetConfigCacheForTest();
  });

  it("默认是「统一执行者」：和以前一样，「方案出来后直接开始执行」可以勾，提交带 unified", async () => {
    const goal = await openForm();
    expect(screen.getByRole("radiogroup", { name: "执行者方式" })).toBeInTheDocument();
    expect(mode("统一执行者")).toHaveAttribute("aria-checked", "true");
    expect(mode("分步指定执行者")).toHaveAttribute("aria-checked", "false");
    expect(autoRun()).toBeEnabled();
    expect(autoRun()).not.toBeChecked();
    expect(screen.queryByText(/分步指定的任务要先为每一步选执行者/)).toBeNull();
    // 执行者那张卡的说明还是原来那句。
    expect(screen.getByText("按步骤动手做")).toBeInTheDocument();

    const input = await submit(goal);
    expect(input).toMatchObject({ executorMode: "unified", autoRun: false, executorAgentId: "jishu-self" });
    await settle();
  });

  it("选「分步指定执行者」：「方案出来后直接开始执行」置灰、自动取消并写明原因；执行者变成每一步的默认值", async () => {
    const goal = await openForm();
    fireEvent.click(autoRun());
    expect(autoRun()).toBeChecked();

    fireEvent.click(mode("分步指定执行者"));
    expect(mode("分步指定执行者")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radiogroup", { name: "执行者方式" })).toHaveAttribute("data-create-executor-mode", "per_step");
    expect(autoRun()).toBeDisabled();
    expect(autoRun()).not.toBeChecked();
    expect(screen.getByText("分步指定的任务要先为每一步选执行者，方案出来后不会直接开始执行")).toBeInTheDocument();
    expect(screen.getByText("作为每一步的默认执行者，方案出来后可以逐步切换")).toBeInTheDocument();

    const input = await submit(goal);
    expect(input).toMatchObject({ executorMode: "per_step", autoRun: false });

    // 切回统一执行者：勾选框恢复，人原来勾的样子不丢（这条在提交前核对）。
    cleanup();
    const again = await openForm();
    fireEvent.click(autoRun());
    fireEvent.click(mode("分步指定执行者"));
    expect(autoRun()).toBeDisabled();
    fireEvent.click(mode("统一执行者"));
    expect(autoRun()).toBeEnabled();
    expect(autoRun()).toBeChecked();
    expect(screen.queryByText(/分步指定的任务要先为每一步选执行者/)).toBeNull();
    const back = await submit(again);
    expect(back).toMatchObject({ executorMode: "unified", autoRun: true });
    await settle();
  });

  it("设置卡里「自动执行」默认勾着：分步指定时照样勾不了，切回去还是勾着", async () => {
    setPluginConfigForTest({ autoRunDefault: true }, COMMAND_CENTER_PLUGIN_ID);
    try {
      const goal = await openForm();
      expect(autoRun()).toBeChecked();
      fireEvent.click(mode("分步指定执行者"));
      expect(autoRun()).toBeDisabled();
      expect(autoRun()).not.toBeChecked();
      fireEvent.click(mode("统一执行者"));
      expect(autoRun()).toBeChecked();
      const input = await submit(goal);
      expect(input).toMatchObject({ executorMode: "unified", autoRun: true });
      await settle();
    } finally {
      __resetConfigCacheForTest();
    }
  });

  it("方向键在两种方式之间移动；选了分步指定记进草稿，切页签回来还在", async () => {
    await openForm();
    fireEvent.keyDown(mode("统一执行者"), { key: "ArrowDown" });
    expect(mode("分步指定执行者")).toHaveAttribute("aria-checked", "true");
    expect(readCreateTaskDraft()).toMatchObject({ executorMode: "per_step" });
    // 取消：草稿不要了。
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull());
    expect(readCreateTaskDraft()).toBeNull();
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
  });
});

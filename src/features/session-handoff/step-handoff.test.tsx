/**
 * 看板上的三样东西（v0.10.1 需求6 三段 H13 / H16 / H17）：步骤卡的执行历史、「换执行者重做」、
 * 方案卡片 / 任务弹窗里的「之前：A」。对照测试清单 B01-CG-8 / B01-CG-9 的组件层。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "@/features/command-center/use-command-center";
import type { CommandCenterAgent, CommandCenterStep } from "@/features/command-center/types";
import { StepCard } from "@/features/command-center/components/step-card";
import { makeStep } from "@/features/command-center/__fixtures__/test-data";
import { canRedoWithAnother, StepPreviousExecutor } from "./components/step-handoff";
import type { HandoffSession } from "./types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({
    chatAgentId: "jishu-self",
    agents: [
      { id: "jishu-self", display_name: "Jishu Agent", capabilities: [] },
      { id: "claude_code", display_name: "Claude Code", capabilities: [] },
    ],
  }),
}));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));

const T0 = 1_767_225_600_000;

const agents = (): CommandCenterAgent[] => [
  { id: "jishu-self", builtin: true, label: "Jishu Agent", usable: true, unusable_reason: null },
  { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
  { id: "codex", builtin: false, label: "Codex", usable: false, unusable_reason: "not_installed" },
];

const refresh = vi.fn(async () => undefined);
const stateOf = (): CommandCenterState =>
  ({
    agents: agents(),
    projects: [],
    candidatesReady: true,
    projectLabel: () => "jishu-hub",
    tasks: [],
    listLoading: false,
    listError: null,
    selectedTaskId: "task-1",
    detail: null,
    detailLoading: false,
    detailError: null,
    refresh,
  }) as unknown as CommandCenterState;

const doneStep = (overrides: Partial<CommandCenterStep> = {}): CommandCenterStep =>
  makeStep({ status: "completed", session_id: "sess-a", agent_id: "jishu-self", ...overrides });

const history = (): HandoffSession => ({
  id: "h1",
  project_path: "D:\\work\\jishu-hub",
  project_encoded: "--D--work--jishu-hub--",
  title: "给登录页加验证码 步骤 1「写验证码组件」",
  current_agent_id: "claude_code",
  origin: { kind: "step", task_id: "task-1", step_id: "task-1-s1" },
  created_at: T0,
  updated_at: T0,
  segments: [
    {
      index: 0,
      agent_id: "jishu-self",
      session_key: "sess-a",
      pending: false,
      start_at: T0,
      end_at: T0 + 60_000,
      start_index: 0,
      end_index: 4,
      switch_at: null,
      switched_from: null,
      reason: null,
      handoff_pending: false,
      handoff_text: null,
      record_path: null,
      record_chars: null,
      status: "completed",
      result_summary: "写完了组件，没处理异常",
      turns: 2,
    },
    {
      index: 1,
      agent_id: "claude_code",
      session_key: "pending-k",
      pending: true,
      start_at: T0 + 120_000,
      end_at: null,
      start_index: 0,
      end_index: null,
      switch_at: T0 + 120_000,
      switched_from: "jishu-self",
      reason: "错误处理太粗",
      handoff_pending: true,
      handoff_text: "【接力说明】",
      record_path: "D:/hub/handoffs/h1-1.md",
      record_chars: 900,
      status: null,
      result_summary: null,
      turns: null,
    },
  ],
});

let withHistory = false;
const redoCalls: Array<Record<string, unknown>> = [];

function installBackend() {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    switch (cmd) {
      case "session_handoff_for_step":
        return withHistory ? history() : null;
      case "session_handoff_redo_step":
        redoCalls.push(args);
        return null;
      case "get_model_picker_options":
        return [{ value: "zhipu/flash", label: "智谱 · flash", thinking_levels: ["off"], reasoning: false }];
      case "get_active":
        return null;
      default:
        return null;
    }
  });
}

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

const option = (value: string) => document.querySelector(`[role="option"][data-option="${value}"]`) as HTMLElement | null;

beforeEach(() => {
  withHistory = false;
  redoCalls.length = 0;
  refresh.mockClear();
  installBackend();
});

afterEach(() => cleanup());

describe("换执行者重做的条件", () => {
  it("E33：做完 / 停下的才能换；正在执行、还没开始的不能", () => {
    for (const status of ["completed", "failed", "interrupted", "blocked", "skipped"] as const) {
      expect(canRedoWithAnother({ status })).toBe(true);
    }
    for (const status of ["running", "queued", "ready", "cancelled"] as const) {
      expect(canRedoWithAnother({ status })).toBe(false);
    }
  });
});

describe("步骤卡", () => {
  it("E44：没换过执行者的步骤——没有执行历史；做完的步骤有「换执行者重做」", async () => {
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={doneStep()} executorAgentId="jishu-self" />
      </CommandCenterContext.Provider>,
    );
    await settle();
    expect(container.querySelector("[data-step-history]")).toBeNull();
    expect(screen.getByRole("button", { name: /换执行者重做/ })).toBeInTheDocument();
  });

  it("正在执行的步骤没有「换执行者重做」（先停再换）", async () => {
    render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={makeStep({ status: "running" })} executorAgentId="jishu-self" />
      </CommandCenterContext.Provider>,
    );
    await settle();
    expect(screen.queryByRole("button", { name: /换执行者重做/ })).toBeNull();
  });

  it("B01-CG-8：执行历史——「第 2 次 · Claude Code」；清单里「第 1 次 · Jishu Agent · 已完成（被替换）」；查看会话进去的是同一个步骤会话", async () => {
    withHistory = true;
    const openSession = vi.fn();
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={doneStep({ session_id: null, agent_id: "claude_code", status: "running" })} executorAgentId="jishu-self" onOpenSession={openSession} />
      </CommandCenterContext.Provider>,
    );
    await waitFor(() => expect(container.querySelector("[data-step-history]")).not.toBeNull());
    expect(container.querySelector("[data-step-history]")?.textContent).toContain("第 2 次");
    expect(container.querySelector("[data-step-history]")?.textContent).toContain("Claude Code");
    const list = container.querySelector("[data-step-history-list]") as HTMLElement;
    expect(list?.textContent).toContain("第 1 次");
    expect(list?.textContent).toContain("Jishu Agent");
    expect(list?.textContent).toContain("已完成");
    expect(list?.textContent).toContain("被替换");
    expect(list?.textContent).toContain("写完了组件，没处理异常");
    fireEvent.click(screen.getByRole("button", { name: "查看会话" }));
    // 步骤的会话号还没出来：进去的是新执行者那一段的临时键（会话页据此打开聚合会话，A 那段折叠着）。
    expect(openSession).toHaveBeenCalledWith("D:\\work\\jishu-hub", "pending-k", "claude_code");
  });

  it("B01-CG-9 的一半：方案卡片 / 任务弹窗里的「之前：A」（没换过人的不画）", async () => {
    const { container, rerender } = render(<StepPreviousExecutor stepId="task-1-s1" version="x" />);
    await settle();
    expect(container.querySelector("[data-step-previous-executor]")).toBeNull();
    withHistory = true;
    rerender(<StepPreviousExecutor stepId="task-1-s1" version="y" />);
    await waitFor(() => expect(container.querySelector("[data-step-previous-executor]")?.textContent).toBe("之前：Jishu Agent"));
  });
});

describe("换执行者重做（H13）", () => {
  it("选执行者（能用的才能选、现在的执行者不可选）、可以写一句不满意的地方；确认后交给后端并刷新任务", async () => {
    withHistory = false;
    render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={doneStep()} executorAgentId="jishu-self" />
      </CommandCenterContext.Provider>,
    );
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /换执行者重做/ }));
    const panel = document.querySelector("[data-step-redo-panel]") as HTMLElement;
    expect(panel).not.toBeNull();
    // 还没选执行者：确认钮灰着。
    expect(screen.getByRole("button", { name: "重做" })).toBeDisabled();
    fireEvent.click(document.querySelector('[data-picker="redo-agent"]') as HTMLElement);
    await waitFor(() => expect(option("claude_code")).not.toBeNull());
    // 现在的执行者不可选；不能用的照常列出、置灰写原因。
    expect(option("jishu-self")?.getAttribute("aria-disabled")).toBe("true");
    expect(option("jishu-self")?.textContent).toContain("当前执行者");
    expect(option("codex")?.getAttribute("aria-disabled")).toBe("true");
    // 原因用指挥台已有的说法（和新建任务表单同一个规矩）。
    expect(option("codex")?.textContent).toContain("未安装");
    fireEvent.click(option("claude_code") as HTMLElement);
    fireEvent.change(screen.getByRole("textbox", { name: "不满意的地方" }), { target: { value: "错误处理太粗" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重做" }));
    });
    await waitFor(() => expect(redoCalls).toEqual([{ stepId: "task-1-s1", agentId: "claude_code", reason: "错误处理太粗" }]));
    await waitFor(() => expect(refresh).toHaveBeenCalledWith("task-1"));
    await waitFor(() => expect(document.querySelector("[data-step-redo-panel]")).toBeNull());
  });

  it("原因可以不写；后端说这一步还在执行时，照那句话告诉人", async () => {
    render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={doneStep()} executorAgentId="jishu-self" />
      </CommandCenterContext.Provider>,
    );
    await settle();
    invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "session_handoff_redo_step") {
        redoCalls.push(args);
        return Promise.reject("STEP_NOT_SETTLED:步骤 1「写验证码组件」还在执行，要换执行者重做请先打断它");
      }
      if (cmd === "get_model_picker_options") return [];
      return null;
    });
    fireEvent.click(screen.getByRole("button", { name: /换执行者重做/ }));
    fireEvent.click(document.querySelector('[data-picker="redo-agent"]') as HTMLElement);
    await waitFor(() => expect(option("claude_code")).not.toBeNull());
    fireEvent.click(option("claude_code") as HTMLElement);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重做" }));
    });
    await waitFor(() => expect(redoCalls).toEqual([{ stepId: "task-1-s1", agentId: "claude_code", reason: null }]));
    expect(await screen.findByRole("alert")).toHaveTextContent("这一步还在执行，要先打断它再换执行者重做");
  });
});

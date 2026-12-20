/**
 * 任务指挥台的会话页签顶上那一块：只浮「动作出错」的提示；出方案状态（重试中 / 放弃了 /
 * 主智能体没交方案）不在会话页顶上显示。
 *
 * 动作状态在这里换成固定的替身：会话页签里挂的是常规会话页（这个文件换成只画记号的替身），
 * 没有能从界面上点出一次「动作出错」的入口。
 */
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { makeDetail, makeEvent, makeTask } from "@/features/command-center/__fixtures__/test-data";
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
const actionState = vi.hoisted(() => ({ error: null as string | null }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));
vi.mock("@/pages/chat-page", () => ({
  ChatPage: () => <div data-testid="chat-page" />,
}));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: () => <span />,
}));
vi.mock("@/features/command-center/use-action-state", () => ({
  useActionState: () => ({
    pending: null,
    error: actionState.error,
    rawError: null,
    run: async () => false,
    clearError: () => {},
  }),
}));

const WAITING = "主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说";

describe("会话页签顶上那一块", () => {
  beforeEach(() => {
    actionState.error = null;
    resetCenterViewForTests();
  });

  it("主智能体这一轮没有交方案：顶上不挂那一行", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 })],
      details: {
        "task-1": makeDetail({
          steps: [],
          task: makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 }),
          events: [makeEvent({ seq: 1 }), makeEvent({ seq: 4, kind: "lead_no_plan", text: WAITING })],
        }),
      },
    });
    const { container } = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await waitFor(() => expect(container.querySelector('[data-task-view="chat"]')).not.toBeNull());
    expect(container.querySelector("[data-plan-status]")).toBeNull();
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("动作出错：顶上照旧浮提示，写的就是错误原话", async () => {
    actionState.error = "后端拒绝：模拟的失败";
    installBackend(invokeMock, {
      tasks: [makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 })],
      details: {
        "task-1": makeDetail({
          steps: [],
          task: makeTask({ status: "pending", total_steps: 0, running_steps: 0, completed_steps: 0 }),
          events: [makeEvent({ seq: 1 }), makeEvent({ seq: 4, kind: "lead_no_plan", text: WAITING })],
        }),
      },
    });
    const { container } = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
    await waitFor(() => expect(container.querySelector('[data-task-view="chat"]')).not.toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent("后端拒绝：模拟的失败");
    expect(container.querySelector("[data-plan-status]")).toBeNull();
    expect(screen.queryByText(WAITING)).toBeNull();
  });
});

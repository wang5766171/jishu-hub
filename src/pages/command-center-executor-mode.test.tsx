/**
 * 「执行者方式」设置去掉后的表单守卫（v0.10.3 需求1；验收 4 的表单一半）：
 * 新建任务表单里没有「执行者方式」这一组了；「方案出来后直接开始执行」不再被任何东西拦着，
 * 勾了就按 autoRun 下发（默认值还是设置里那一项，确认29）。经真实页面操作（点「新建任务」打开表单），
 * 断言落在发给后端的入参上。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
afterEach(() => cleanup());
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
afterEach(() => resetCenterViewForTests());
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { openCreateFormUi } from "@/features/command-center/__fixtures__/open-create-form";
import { readCreateTaskDraft, clearCreateTaskDraft } from "@/features/command-center/create-task-draft";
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
  fireEvent.change(goal, { target: { value: "给登录页加验证码" } });
  await settle();
}

beforeEach(() => {
  __resetConfigCacheForTest();
  setPluginConfigForTest({ autoRunDefault: true, defaultTier: "full_auto" }, COMMAND_CENTER_PLUGIN_ID);
  clearCreateTaskDraft();
});

describe("「执行者方式」设置去掉（v0.10.3 需求1）", () => {
  it("表单里没有「执行者方式」这一组，也没有两档单选（验收 4）", async () => {
    await openForm();
    expect(screen.queryByText("执行者方式")).toBeNull();
    expect(document.querySelector("[data-create-executor-mode-field]")).toBeNull();
    expect(document.querySelector("[data-create-executor-mode]")).toBeNull();
    expect(document.querySelectorAll("[data-executor-mode]").length).toBe(0);
  });

  it("「直接开始执行」不再被拦：默认跟着设置勾着，提交原样下发 autoRun", async () => {
    await openForm();
    const autoRun = screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }) as HTMLInputElement;
    expect(autoRun.checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toBeTruthy());
    const args = argsOf(invokeMock, "command_center_create_task")[0] as unknown as Record<string, unknown>;
    expect(args.autoRun).toBe(true);
    // 入参里也不再带 executorMode（后端命令的形参同样没了，契约测试钉着）。
    expect(args.executorMode).toBeUndefined();
  });

  it("人手动关掉「直接开始执行」：按没勾下发", async () => {
    await openForm();
    const autoRun = screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }) as HTMLInputElement;
    expect(autoRun).toBeTruthy();
    fireEvent.click(autoRun);
    expect(autoRun.checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_create_task")).toBeTruthy());
    expect((argsOf(invokeMock, "command_center_create_task")[0] as unknown as Record<string, unknown>).autoRun).toBe(false);
  });

  it("草稿里不再记执行者方式（切页签回来也没有旧痕迹要迁移）", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }));
    const draft = readCreateTaskDraft();
    expect(draft).toBeTruthy();
    expect((draft as unknown as Record<string, unknown>).executorMode).toBeUndefined();
  });
});
